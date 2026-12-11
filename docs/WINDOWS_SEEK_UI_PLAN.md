# Windows 进度条拖动、切歌与媒体会话加固方案

> 本文档基于 `main` 源码审计（[windows/player.js](../windows/player.js)、[windows/startup.js](../windows/startup.js)）与既有 Windows 实测记录（[windows-smtc-control.json](./verification/windows-smtc-control.json)）整理，供 Windows 端实机开发与验收使用。
> **严格遵守仓库约束**：不改宿主 UI、不改 CSP、解码器不碰 `PlaybackClock`、Windows 实机证据单独记录，不以 Mac 实测代替 Windows 验收。

---

## 一、待修复的 4 项具体问题与最小落地方案

### 1. 拖动松手保护窗口仍有强制进度穿透，且暂停/回退后缺少主动进度同步
- **代码位置**：[windows/player.js](../windows/player.js)（`sliderInteracting` / `sliderReleaseUntil` 第 356–381 行、`deliverSeek()` 第 479–495 行）
- **问题表现**：
  1. `pointerup` 后 250 ms 的 `sliderReleaseUntil` 只拦截了普通 `progress(c, false)` 心跳；如果旧 Seek A 的 `deliverSeek()` 恰好落在用户第二次拖动手势 B 松手、但 B 的 `audioplayer.seek` RPC 还没进桥的空窗期，A 仍被当作当前代次并调用 `progress(c, true)` 强发旧位置 A，导致滑块弹回。
  2. `deliverSeek()` 仅在 `valid && c.playing` 时补发 `progress(c, true)`；**暂停态 Seek** 以及 **Seek 失败后已恢复到原生播放的 Seek** 缺少主动位置/状态同步。
  3. 连续 Seek 时，旧请求被顶掉（`!valid`）会在第 488 行发 `event('Seek', [c.id, item.mark, -1, currentPosition(c)])`——其中 `currentPosition(c)` 是旧播放位置，可能把界面滑块砸回旧点。
- **最小修复**：
  1. 绑定手势保护到当前曲目实例（`sliderInstanceKey`），并在 `progress(c, force)` 入口对 `sliderInteracting || performance.now() < sliderReleaseUntil` 统一拦截（收到新 `audioplayer.seek` 时立即清掉手势窗口交由新请求接管）。
  2. 独立维护 `seekRevision`（与 Play/Pause 的 `revision` 解耦），`deliverSeek()` 在被新 Seek 顶掉（`!valid`）时优先回报最新待完成目标 `c.pendingStreamSeek?.target` 而非旧 `currentPosition(c)`；有效完成时按当前后端（Web 播放/暂停或原生恢复成功）同步一次真实位置与状态。

### 2. 曲尾快慢路径与恢复路径丢失 Seek 目标或播放意图
- **代码位置**：[windows/player.js](../windows/player.js)（尾部保护第 249 行、慢路径 `seekWhenReady` 第 422–470 行、恢复 `recover()` 第 944–1055 行、Load 异常第 1269 行、快路径第 1524–1545 行）
- **问题表现**：
  1. 曲尾等待 Seek 期间若旧音频节点自然结束（`c.playing` 变为 `false`），此时用户再次拖到**已缓存**区间走快路径，快路径只看 `wasPlaying = c.playing`（已为 `false`），会把位置写到目标却停在暂停态。
  2. 后台 `stream-failed` 触发 `recover()` 时先取消了 `pendingStreamSeek`，随后按旧时钟恢复，丢失用户刚拖的目标。
  3. 加载期间用户已 Seek 写入 `c.offset`，若 Web Load 失败回退原生，未把 `c.offset` 传给原生 Seek。
- **最小修复**：
  1. 统一快慢路径的播放意图判断：`intendPlay = !!(c.playing || c.pendingStreamSeek?.intendPlay || c.intent)`，旧节点在等 Seek 期间退出后，快路径命中缓存也能正常 `clock.start(c, ..., target)` 继续播。
  2. `recover()` 取消 `pendingStreamSeek` **之前**先捕获 `c.pendingStreamSeek?.target` 与播放意图；Web Load 失败回退时把 `c.offset` 作为 `seekTarget` 传入 `recover()`，原生 Load → Seek 确认后再统一同步状态。

### 3. 旧原生事件穿透事件桥，接认期旧控制可切断已发声的新曲
- **代码位置**：[windows/startup.js](../windows/startup.js)（事件桥第 41 行）、[windows/player.js](../windows/player.js)（原生过滤第 1080–1125 行、Load 异常第 1269 行、接认与清理第 1411–1495 行）
- **问题表现**：
  1. `observe()` 对旧曲 ID 的原生事件直接放行，同 ID 的原生 `audioplayer.onSeek` 也未纳入 Web 所有权过滤列表；`recover()` 把 `c.owns` 置 `false` 后、原生 Seek 确认前的旧原生进度会提前透传到宿主 UI 导致回跳。
  2. 旧 Load 的异常分支会无条件发 `audioplayer.onBuffering(0)`，可能误清当前新曲的缓冲指示。
  3. 接认期（`claim` 阶段）针对上一曲实例的延迟 Seek 会清掉已经发声的候选节点并转发给旧原生实例（上一曲的 `Stop` 已命中 `claim-cleanup-stop` 放行，但延迟 `Seek` 仍会误清候选）。
- **最小修复**：
  1. 让内部原生等待器先消费事件，宿主只接收**当前实例且已确认**的进度与 Seek 结果（`restoring` 期间按当前实例和 `recoverySeeks` 门控旧原生进度）。
  2. 旧 Load 异常分支仅在 `current === c` 时发 `Buffering=0`。
  3. 接认期将上一曲实例的延迟 `seek` 与已验证的新曲用户操作按实例严格区分，避免误清已发声候选；候选被宿主 `load` 接认后主动补发一次当前实际位置 `progress(c, true)`。

### 4. Windows SMTC（系统媒体控制）策略与 `shared/media-seek-coalescer.js` 复用边界
- **依据**：历史实测（[windows-smtc-control.json](./verification/windows-smtc-control.json)，客户端 `3.1.43.205627`）在 Web 组记录了单会话（`cloudMusicSessionCount: 1`）、标题匹配、Playing/Paused 与暂停/继续控制，时间线位置和终点均为 0 秒，Seek 控件禁用（`seekControlEnabled: false`）；原生对照记录了恢复后 Playing、暂停与 `seekControlEnabled: false`（未单独记录会话数、标题与恢复播放，也未验收跨曲状态）。
- **落地建议**：
  - **保持宿主单一 SMTC 会话**，不要在 Windows 页面里额外构造第二个 `MediaSession` 抢占 SMTC。
  - [windows/package.py](../windows/package.py) 已打入 `shared/media-seek-coalescer.js`、`shared/mp3-demuxer.js`、`shared/webcodecs-decoder.js`；本次优先落地上述第 1–3 项的实例/代次、目标保护与过期结果治理；**仅当后续新版 Windows 网易云宿主经实机确认开放 SMTC `seekto` 拖动入口时**，再直接复用 `GaplessMediaSeekCoalescer` 合并系统手势，避免无实机验证的盲接。

---

## 二、Windows 实机验收检查清单

在装有网易云音乐 Windows 客户端的机器上完成修改并用 `python3 windows/package.py`（配合本机 `orpheus.ntpk`）打包安装后，建议按以下清单逐项实测并记录到 `docs/verification/`：

1. **客户端内拖动未缓存 FLAC 远端位置**：松手后进度条不回弹旧时间，缓冲就绪后从目标精确出声。
2. **快速连续拖/点两次进度条**：前一次被顶掉的 Seek 不把滑块弹回旧位置，最终落点与第二次目标一致。
3. **暂停态拖动**：拖动后停在目标位置且不误触发播放。
4. **曲尾最后 1 秒内拖动（命中缓存 & 未命中缓存）**：不误切下一首、不意外停在暂停态。
5. **自然无缝跨曲接认**：切歌瞬间无停顿、无旧曲清理误杀新曲、切歌后进度立刻归位推进。
6. **MP3 流式播放与异常回退**：确认当前默认包冷选在线 MP3 仍走原生、原生字节源（[windows/native-byte-source.js](../windows/native-byte-source.js)）只接受 FLAC；WebCodecs MP3 流式路径仅在具备完整 MP3 字节流输入（非 `partial`）且宿主支持 `AudioDecoder` 时进入。验证回退原生时目标位置与播放意图不丢失。

# Windows 0.4.36：全局审查修正的实现与验证规划（源码，未实机）

0.4.36 只有源码变更，**没有在 Windows 上打包、安装或运行**。审查过程与 Mac 证据见 [全局审查](GLOBAL_REVIEW_2026-12-13.md)；Mac 端的同类修正已在 Mac 0.3.24 实机验证，不能当作 Windows 证据。

## 源码变更

| 问题 | 位置 | 实现 |
|---|---|---|
| 原生取数 8 秒 `cache-timeout` 被报成 `cancelled`，共享层随后改走网页 CDN | `windows/player.js` 中 `readCache` 包装 | `signal.reason === 'cache-timeout'` 时抛出 `native-only-cache-read-timeout`。其他以 `-timeout` 结尾的错误统一加 `native-only-` 前缀；其余错误仍归为 `native-only-cache-provider` |
| 超时被改写成永久失败 | `windows/streaming.js` 有界流的 catch、FLAC 元数据续读的 catch | `native-only-*-timeout` 原样抛出，交给共享层 `AudioResources` 走退避，第 3 次才记永久 |
| Web 加载期间确认的 Seek 在回退原生后丢失 | `windows/player.js` 中 `loadOwned` 回退分支与 `seekAfterFallback()` | 详见下文 |
| 曲终没有后继（含接认超时）时原生保持静音、AudioContext 不释放 | `windows/player.js` 中 `scheduleIdleRelease()`，由 `boundary()` 的无接认分支和 2.2 s 接认超时调用 | 15 s 后，若 `current === c`、`!c.owns`、`!c.loading`、`!claim`、`!restoring` 同时满足，关闭输出时钟并释放原生静音门 |
| 开关重开会清除 `native-cache-stop-failed` | `windows/native-cache-session.js` 中 `resetFault()` | 不再清除这一故障；只有可恢复的故障可以被重置，与 Mac 一致 |

**加载期 Seek 回退的实现细节**

1. 触发条件：不是 resume 回退，且 `c.offset > 0`。
2. 在转发 Load 之前，先用 `bridge.wait('audioplayer.onLoad', …, 8000)` 挂好等待，并记下 `seekBefore = c.latestNativeSeek`。
3. 原生 onLoad 返回后，必须同时满足以下条件才补发 Seek：
   - `current === c`，且 `!c.owns`；
   - 返回 `code === 0`；
   - `latestNativeSeek` 没有变化，即期间没有更新的原生 Seek。
4. 补发前先把标记加入 `bufferedRecoverySeeks`，屏蔽这次补发产生的回执，然后调用 `requestEvent('seek', …)`。
5. 补发失败时记 `fallback-seek-failed`；等待对象在 `finally` 中释放。

## 打包与安装

1. 在 Windows 上执行 `python windows/package.py`（默认读取 `C:\Program Files\NetEase\CloudMusic\package\orpheus.ntpk`），生成 `dist/gapless-player-windows-0.4.36.plugin`。
2. 插件目录里同一 slug 只保留一个活动包，旧的 0.4.34 包移到目录之外备份。
3. 重启网易云，核对以下几项：
   - 运行目录里 manifest、main、startup 的哈希与包一致；
   - 诊断里显示 0.4.36；
   - trace 中出现 `loaded`、`selector-connected`、`menu-mounted`。

## 验证步骤

| # | 场景 | 操作 | 期望 |
|---|---|---|---|
| 1 | 加载期 Seek 后回退 | 选一首未缓存曲，在 Web 加载完成前拖到中段，再让 Web 失败（断网，或临时让 `readCache` 抛错） | trace 顺序为 `web-load-fallback` → 原生 `onLoad` → 一次 Seek 回执被屏蔽；原生从拖动位置开始播放，进度条不回到 0 秒 |
| 1b | 回退期间再次拖动 | 同上，在原生 onLoad 返回前再拖到另一个位置 | 不补发旧的 Seek，播放停在第二次拖动的位置 |
| 2 | 队列末尾 | 顺序播放模式下，让最后一首自然结束 | 约 15 s 后，系统音量合成器里网易云的 Web 音频会话消失，原生音量恢复；再按播放能正常出声 |
| 2b | 接认超时 | 让下一首在边界后 2.2 s 内无法接认（例如在边界前断开原生选曲） | 出现 `claim-timeout`，约 15 s 后同样释放 |
| 2c | 15 s 内恢复 | 第 2 项结束后 5 s 内按播放或切歌 | 不发生释放，播放不受影响 |
| 3 | Stop 故障在开关后保持 | 让原生 Stop 失败，使 `fault` 为 `native-cache-stop-failed`，然后关闭再打开开关 | `fault` 仍然存在，辅助通道不重新启用 |
| 4 | 超时走退避 | 让原生取数超过 8 s | 失败原因为 `native-only-cache-read-timeout`，随后退避重试，第 3 次才永久失败；整个过程不出现网页 CDN 请求 |
| 5 | 回归 | 已缓存曲自然跨曲、手动切歌、SMTC 暂停／播放／拖动 | 与 0.4.34 一致，`lastFallback` 为空 |

## 暂缓问题：接认超过 2.2 s

**现象（源码推断，未实测）**
- `boundary()` 交出所有权后，`claim-timeout` 会在 2.2 s 时清掉 claim，停止已经在出声的候选曲。
- 如果宿主的 Load 晚于 2.2 s 才到，这首歌会从 0 秒重新播放。
- 历史实测的接认耗时只有 110–220 ms。

**修复方向**
- 2.2 s 只用来判定"宿主没有选这一行"。
- 如果候选曲仍在出声，且宿主快照显示它是当前行，就延长等待到 8 s（与 `bridge.wait` 一致）。
- 晚到的 Load 按接认处理，带上当前位置，不再从 0 秒开始。

**决策条件**
- 只有 Windows 实机记录到真实接认时间超过 2.2 s，才实施这个改动。
- 需要的证据：`boundary` 和 `claimed` 两条 trace 的时间差，以及当时的 CPU 或磁盘负载。

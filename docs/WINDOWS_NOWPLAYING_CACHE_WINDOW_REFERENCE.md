# Windows 实现参考：系统媒体闪烁、后台任务窗口与命令去重

来源：Mac 0.3.23 实机结论，见 [Mac 记录](MAC_NOWPLAYING_CACHE_WINDOW_0.3.23.md)。本文是 Windows 设计参考，**没有 Windows 运行包、安装或实机证据**；Mac 结果不能替代 Windows 验收。Windows 当前源码 0.4.35 未按本文修改。

## 平台差异先行

| 项目 | Mac 0.3.23 | Windows 现状（源码 0.4.35） | 移植前提 |
|---|---|---|---|
| 系统媒体发布者 | Chromium MediaSession 与原生共用进程内 `MPNowPlayingInfoCenter` | 插件不发布 MediaSession；SMTC 由网易云原生发布，既有实测无时间线／Seek（[windows/README](../windows/README.md)） | 先实测 SMTC 在 Web 接管时显示什么 |
| 后台原生任务 | `native-source.js`：Load → Seek → 等待 → Stop → park | `native-cache-session.js`：Load → getPlayedTime 轮询 → Seek → 等待 → Stop，无 park | 先实测隐藏任务是否改写 SMTC、是否响应媒体键 |
| 后台补齐 | 共享 `native-cache-fill.js`，曲首窗口 | `player.js` 内 `maybeFill()`／`retiredFills`，随时启动，当前与前曲交替 | 可直接对照改造 |
| 系统命令来源 | 原生 hotkey 与 Chromium 两路同时到达 | 无 Chromium MediaSession 路径 | 先确认是否仍有两路（全局热键＋SMTC） |

## 1. 先做的 Windows 实测（不改代码）

1. 读取 SMTC 真实状态：用 `GlobalSystemMediaTransportControlsSessionManager`（PowerShell/WinRT 或小工具）每 30–50 ms 记录网易云会话的 PlaybackStatus、Timeline 与标题，和插件 trace 按时间戳对齐。只读，不发送命令。
2. 分别观察：已缓存曲开播、无缝跨曲、未缓存曲开播（隐藏任务 Load/Seek/Stop）、宿主 `player.setInfo`/`setCover`/`setCurrentPlay`/`setLikeMark` 到达时，SMTC 是否短暂变为暂停、标题是否变成别的曲目。
3. 隐藏任务 Stop 后，用 SMTC 或媒体键发 Play/Pause/Next，确认原生是否对已停止的 `*_gapless_cache_*` 条目响应（Mac 上会响应并回写暂停与旧位置）。
4. 按一次媒体键「下一首」，确认插件或宿主收到几次命令及间隔。

只有对应现象在 Windows 复现，才移植对应改动；未复现的项保持现状并记录证据。

## 2. 宿主迷你播放器调用截留（仅当第 1.2 步复现）

Mac 实测 `player.setInfo` 单独即可让系统状态变暂停。Windows 若同样如此：

- 在 Windows `startup.js` 的 `ncmChannel` 调用钩子处拦截上述四个调用；接管期间（Web 拥有输出、非恢复中）立即回调宿主（宿主经 `Vt.call` 等待回调，不回调会卡住切歌流程），记录每个命令的最新参数。
- 回原生（恢复事务开始、原生重新 Load 之前）按 setCurrentPlay → setInfo → setCover → setLikeMark 重放最新值。
- 若 Windows SMTC 本就以原生为唯一发布者，截留会让 SMTC 标题停在旧曲——此时**不要截留**，改为评估让原生 SMTC 消费 Web 快照（见 [系统媒体所有权](SYSTEM_MEDIA_OWNERSHIP.md) 的 Windows 要求）。

## 3. 后台补齐只在曲首窗口启动（建议优先评估）

即使 SMTC 不闪，原生任务也占用下载与原生实例；集中到曲首可减少曲中扰动。对照 `windows/player.js`：

```js
// 设定窗口：首次出声（web-start 等价点）与无缝接认时
c.fillWindowAt = performance.now();
const FILL_WINDOW_MS = 20000;

function maybeFill(c) {
  if (!cacheQueue) return;
  if (!fillSafe(c)) { cancelFill(); return; }
  // ...retiredFills 清理不变...
  if (fillJob || performance.now() < fillAfter || cacheQueue.running || cacheQueue.queue.length) return;
  if (performance.now() - (c.fillWindowAt ?? -Infinity) >= FILL_WINDOW_MS) return; // 只门控新任务
  // 选择顺序改为：当前曲 → 已预约下一首（native-source 来源）→ retiredFills
  // 替换 preferRetiredFill 交替逻辑
}
```

- 运行中的任务仍由 `fillSafe()` 管理，不因窗口截止中断。
- 下一首：取已选定的无缝后继（`selected?.entry`），仅当其来源为原生缓存源时补齐，避免网络流式来源被二次下载；`valid()` 需同时确认后继未变化。
- 预算：任务可延长至 8–12 s（`batch()` 允许 ≤10000 ms），但应在等待期间每 500 ms `snapshot()`，完整即提前 Stop。需先确认 Windows 原生在非播放 Load 期间是否持续下载整首；若只缓冲到 Seek 附近，则延长无意义，保持现有短预算。
- MP3／网络来源：若 Windows 也有「听满 30 s 后回填」，改为结束时记入 `retiredFills`，在下一首窗口补齐。

## 4. 连续任务只 park 一次（仅当第 1.3 步复现）

- 在 `NativeCacheSession` Stop 后加载一个永不成功的空条目（其事件按任务 id 一样吞掉，不进宿主），使原生不再对隐藏任务响应系统命令。
- park 延迟到队列空闲约 900 ms；新任务开始取消待 park；`quiesce`／清缓存前立即补 park；原生播放或恢复阶段禁止 park（会替换原生正在播放的条目）。
- Windows 的 park 条目必须验证：Load 失败事件不会触发宿主错误跳歌，`getPlayedTime` 不会把空条目当成当前曲。

## 5. 系统命令跨通道去重（仅当第 1.4 步复现）

Mac 上同一命令两路到达间隔 89–170 ms，原 80 ms 窗口不够。规则：

```js
const last = lastTransport;
if (last?.group === group
  && (now - last.at < 80 || (last.source !== source && now - last.at < 1000))) return true; // 视为同一命令
lastTransport = { group, at: now, source };
```

同通道 80 ms 外的连按保留为两次；跨通道 1 s 内合并。group：play/pause/toggle 归为 playback，上一首、下一首各自一组。

## 6. Windows 验收口径

- SMTC 状态／标题与插件 trace 对齐的时间线（开播、跨曲、曲中、Seek、上一首/下一首），分别标注已缓存／未缓存。
- 宿主切歌流程无卡死（截留回调生效）、恢复原生后 SMTC 标题与红心正确。
- 曲首窗口外 0 个新原生任务；窗口内任务数、完整率与失败退避。
- 不以 Mac 记录、源码相似或打包成功宣称 Windows 已验证。

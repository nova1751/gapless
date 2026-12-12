# Mac 0.3.23：控制中心闪烁、拖进度回弹与连跳两首

范围：仅 Mac 3.1.12（3444）＋ BetterNCM-mac 0.1.7 实机。Windows 未操作，对应设计见 [Windows 实现参考](WINDOWS_NOWPLAYING_CACHE_WINDOW_REFERENCE.md)。机器记录见 [verification/mac-nowplaying-0.3.23.json](verification/mac-nowplaying-0.3.23.json)。

## 根因

网易云原生播放器与 Chromium 页面在同一进程，共用一个 `MPNowPlayingInfoCenter`，后写覆盖先写。Web Audio 接管后原生后端闲置，但它每次有动作仍把自身状态写入控制中心：暂停、速率 0、进度 0:00，标题为它记得的最后一首。插件只能拦截页面↔原生消息，不能拦截原生直接调用系统。

用只读 MediaRemote 探针（Apple 签名的 `/usr/bin/perl` 加载，macOS 15.4+ 仍可读取）逐 30 ms 记录系统真实状态，与插件 trace 对齐，确认以下写入源：

| 触发 | 控制中心表现 | 处理 |
|---|---|---|
| 宿主 `player.setInfo` | 约 10–30 ms 后变暂停、速率 0 | 接管期间截留 |
| `setCurrentPlay` / `setCover` / `setLikeMark` | 单独不触发暂停 | 一并截留，回原生时重放最新值 |
| 原生后台缓存任务 Load | 整个条目被覆盖（8 键、旧标题、速率 0） | 无法避免，集中到曲首窗口 |
| 任务 Stop 后的 park Load | 变暂停 | 连续任务只 park 一次 |
| 已 Stop 的任务条目响应控制中心 Seek | 写回暂停与旧位置（回弹） | 任务后 park 空条目 |

修复速度实测（同一原生写入后）：仅补发位置约 140 ms 恢复「播放」、约 680 ms 恢复标题/进度；暂停→播放切换同样约 150/650 ms；重设相同 metadata 被 Chromium 去重无效；标题加零宽字符约 590 ms 且播放标志不恢复。结论：每次原生写入都有 0.15–0.65 s 可见闪烁，只能减少写入次数，不能靠更快修复消除。

## 变更

- `startup.js`／`player.js`：接管期间（`S.enabled`、MediaSession 活跃、phase 非 native/warming/pausing/restoring 且 `S.claim || current.owns`）截留四个迷你播放器调用并立即回调，保证宿主 `await` 结束；`restoreNative` 进入 `restoring` 后按 setCurrentPlay → setInfo → setCover → setLikeMark 重放最新值。
- `native-source.js`：每个任务 Stop 后加载永不成功的 park 条目，使原生不再对隐藏任务响应控制中心命令；改为空闲 900 ms 后 park，新任务开始取消待 park，`quiesce` 立即补 park；`canPark` 保证不在原生播放阶段加载空条目。后台补齐任务（无 wantRange）每 500 ms 检查完整性，完整即结束。
- `player.js` 后台补齐：只在曲首 20 s 窗口内启动新任务（`fillWindowAt` 于 web-start 和无缝 transition 设置），运行中的任务不受窗口截止；优先级 当前曲 → 已预约下一首（仅 native-source 来源）→ 已听过的前曲。MP3（network 来源）不再在第 30 s 补齐，结束时记入前曲、在下一首曲首窗口补齐。
- `player.js` 后台任务事件只补发位置，不再做暂停→播放切换（该切换本身就是可见闪烁）；原生写入约晚于 onLoad 80 ms，因此立即与 120 ms 各补一次。
- `media-session.js`：同一控制中心命令同时经原生 hotkey 与 Chromium 到达，实测间隔 89–170 ms，原 80 ms 去重让一次「下一首」跳两首。改为：同通道 80 ms 内合并（保留用户快速连按），跨通道 1 s 内合并。
- 早前未发版改动一并发布：Seek 到未解码区间 300 ms 宽限后原地缓冲（保持「播放」意图），欠载原地重缓冲而非回原生；MP3 回填按 demuxer seekPlan 生成字节索引。

## 实机结果（Mac）

| 场景 | 结果 |
|---|---|
| 已缓存曲目连续切歌/开播 8 次 | 控制中心全程播放，无闪烁 |
| 无缝跨曲（含刚下载完成的下一首） | 全程播放，标题直接切换，其后 40 s 无原生任务 |
| 未缓存曲首 | 约 6 次短闪，全部在开头约 2.2 s 内 |
| 同曲窗口后 53 s | 0 次闪烁、0 个原生任务 |
| 任务刚 Stop 的间隙内及之后用控制中心 Seek | 无回弹 |
| 下一首／上一首／下一首各一次 | 各只跳一首 |

## 限制

- 未缓存曲首仍有约 6 次短闪；可再将首个播放读取任务延续为补齐任务以省一次 Stop/Load，本版未做。未缓存曲起播约 1.2 s 不变。
- 本机网络下原生首次触碰即在约 1 s 内下完整首，「下一首未完整」的补齐路径未被自然触发，仅用临时脚本核对选择顺序与窗口门控；MP3 延后补齐同样只做了逻辑核对。
- 截留 `setLikeMark` 期间原生的红心状态不随切歌更新，回原生时补发。
- 未做声音回录；探针只证明系统 Now Playing 状态，不代表设备输出无缝。

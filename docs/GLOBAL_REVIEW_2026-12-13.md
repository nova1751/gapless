# 全局审查与修正（2026-12-13）

基于 Mac 0.3.23／Windows 源码 0.4.35，修正后发布为 **Mac 0.3.24**，Windows 源码为 **0.4.36**。本轮由 Claude 与 Codex 分别全量审阅，结论逐条回到源码核实后才落地。下表的“确认方式”均为源码层面；Mac 实机结果见下文 [Mac 实机验证](#mac-实机验证)。**Windows 未打包、未安装、未实机操作**，实现说明与验证规划见 [Windows 0.4.36](WINDOWS_GLOBAL_REVIEW_0.4.36.md)。

## 已修正

| 问题 | 平台 | 修正 | 确认方式 |
|---|---|---|---|
| 共享层 8 秒 `cache-timeout` 被报成 `cancelled`，共享层随后改走网页 CDN，违反“原生取数开始后不做第二路下载” | Mac、Windows | Mac `native-source` 读取、Mac 完整缓存探测（仅 `canNativeIndex` 的 FLAC）、Windows `readCache` 包装都识别 `signal.reason === 'cache-timeout'`，抛 `native-only-cache-read-timeout` | 隔离脚本：0 次 CDN 请求 |
| 一次临时超时让该曲在会话内永久走原生 | 共享层 | `native-only-*-timeout` 改用已有退避，第 3 次才永久；Windows 包装、`streaming.js` 的有界流和 FLAC 元数据续读保留超时原因，不再改写成永久的 `decode-indexed-unavailable`／`native-only-cache-provider`／`index-required` | 代码检查；隔离脚本确认退避次数 |
| Mac：放开超时重试后，下一首会在曲中按退避重试，每次多一次辅助原生 Load 和控制中心闪烁 | Mac | `prefetch()` 在下一首已有失败记录时不再重试；宿主 Load 会清空失败表，即每次 Load 只试一次 | 代码检查 |
| Mac 停靠丢失：后继任务在 Load 前失败，或停靠计时器到点时队列仍忙 | Mac | `needsPark` 标记：Stop 成功后置位，park 后清零；任务结束时重新预约；计时器遇到队列忙时延后 | 隔离脚本：忙时不停靠、空闲后只停靠一次 |
| 媒体会话释放后，旧去重记录仍会吞掉命令 | Mac | `release()` 清空 `lastTransport`；跨通道 1 秒去重逻辑保持不变 | 代码检查 |
| 清缓存的准备失败经 `bridge.onError` 交还原生 | Mac | 只记 `native-cache-clear-prepare-failed` | 隔离脚本：原始清缓存请求只转发一次 |
| Web 加载期间已确认的 Seek，在回退原生后丢失，从头播放 | Windows | 非 resume 的回退在原生 onLoad 后补发 Seek；回执用 `bufferedRecoverySeeks` 屏蔽；若期间已有更新的原生 Seek 则不补发 | 代码检查；**需 Windows 实机** |
| 曲终无后继（含接认超时）时，原生保持静音，AudioContext 不释放 | Windows | 15 秒后释放空闲输出和原生静音门；期间恢复播放、加载、接认或恢复则跳过 | 代码检查；**需 Windows 实机** |
| 开关重开会清除 `native-cache-stop-failed`，与自身注释及 Mac 不一致 | Windows | `resetFault()` 不再清除这一故障 | 代码检查 |

## 确认存在、暂缓（需实机证据）

- **Windows 接认超过 2.2 秒会停掉已出声的候选**，晚到的 Load 从 0 秒重播。历史实测接认为 110–220 ms。修复会改动交还流程，需 Windows 实机验证。
- **Mac 在恢复期和曲终 `transitioning` 窗口内，`valid()` 为 false 时抛 `cancelled`，共享层随后走 CDN。** 改成原生失败会让下一首无法复用这次读取，改变每次换曲的起播行为，需先确认宿主事件顺序。
- **`quiesce()` 停靠前不检查 `canPark`。** 改动会影响交还原生流程。

## 审阅后未采纳

- **相反的系统媒体命令按组合并。** 文档记录了原生与 Chromium 争写同一条正在播放条目；两边状态不一致时，同一次按键可能产生一份 `pause` 和一份 `play`。拆开合并会让一次按键自我抵消。
- **Windows `prepare()` 遇到 `native-only-*` 后放弃当前候选，以及第 3 次超时记永久。** 两者都是有意保留的上限，避免曲中反复发起辅助原生 Load。
- **心跳和 store 更新时全量扫描队列。** 隔离基准中 5000 行约 0.5–1 ms，收益不足以抵消缓存失效的风险。
- **下一首首次补缓冲读 16 秒。** 低优先级任务，前台 Seek 会抢占。
- **Mac 加载中切换账号**，以及模式往返导致多一次预取：触发罕见。

## 推测项（未证实）

- MP3 走 WebCodecs 时只裁剪了 LAME 记录的 delay／padding，可能未补偿 529 采样的解码器延迟，MP3 之间可能有约 12 ms 偏差，需要回录验证。
- 恢复原生时使用 Load 时的 `c.info`，长时间会话后签名 URL 可能过期。

没有新增测试用例，没有执行项目 lint、tsc 或应用构建；只做了变更 JS 的语法检查、现有单测（11/11）和仓库外的隔离脚本。

## Mac 实机验证

**仅 Mac**，网易云 3.1.12（3444）＋ BetterNCM-mac 0.1.7，时间为 2026-12-13。

**包与版本**

- 先用工作区源码打包（仍标 0.3.23）完成下表全部测试，再只把版本号改为 **0.3.24** 重新打包、安装、冷启动。
- 0.3.24 的包、活动插件与运行 `player.js` 哈希一致，运行版本为 0.3.24；接管冒烟测试正常，无回退（见[机器记录](verification/mac-global-review-2026-12-13.json)）。
- 原 0.3.23 发布包已备份在 `gapless-backups/`。
- 同版本号覆盖安装时，宿主不会重新解压。需要先执行 `bncm-mac reload`，再完整重启。

**测量方法**

- 页面状态通过 `tools/inspect-mac.mjs` 读取。
- 系统 Now Playing 由只读 MediaRemote 探针读取：经 `/usr/bin/perl` 加载，每 30 ms 一次，只记录速率、时长、进度和条目哈希，不记录标题。
- 控制中心命令用 `MRMediaRemoteSendCommand` 发送。
- 两边按 `performance.timeOrigin` 对齐。

| 场景 | 结果 |
|---|---|
| 控制中心连按两次下一首（间隔约 440 ms） | 恰好前进两首；每次按键的两路副本合并为一次执行；无回退 |
| 控制中心暂停／播放 | 各执行一次，Now Playing 对应变化，无额外闪烁 |
| 未缓存曲开播 | 原生辅助通道跑 2 个批次（当前曲＋下一首预取），空闲后**只 park 1 次**；此后 12–18 秒 Now Playing 零变化。开头约 4 秒内有 6 次短暂“暂停”，与 0.3.23 基线相同（每次原生 Load／Stop 都会改写 Now Playing，持续 100–300 ms，期间显示原生自己的旧条目） |
| 未缓存曲开播 2.7 秒后用控制中心拖到 200 s | 一次到位，无回弹；park 后 Now Playing 稳定在当前曲。小文件在原生首次 Load 时已整首下载，拖动没有落进缺口 |
| 已缓存曲用控制中心拖到 150 s | 一次到位，无回弹，25 秒内零变化 |
| 已缓存曲自然跨曲 | `scheduledGapFrames: 0`，接认 148.6 ms，跨曲点无闪烁；之后 33 秒曲中零变化 |
| 原生批次进行中调用插件侧清缓存钩子 `cacheClearRequested` | 返回 `prepared`；静默时补 park；播放未中断、未回退 |

**清缓存一项需要说明**

- 为了不清空用户的真实音频缓存，只调用了插件钩子，没有转发 `storage.clearCache`。
- 因此宿主不会回调 `onclearcache`。10 秒后触发 `native-only-cache-clear-timeout`，当前曲（仍在从原生缓存流式读取）在下一次读取时失败，**无缝交回原生**（10.19 s，`confirmed: true`）。
- 这是宿主 10 秒内不回调时的设计降级。完整的真实清缓存流程未验证。
- 清缓存期间下一首预取 8 秒超时，记为 `native-only-cache-read-timeout`（走退避），之后没有曲中重试。
- 测试制造的故障已通过重启清除。

**未覆盖**

- 下一首预取在**正常播放中**失败后不重试，没有自然触发，只做了逻辑核对。
- 曲中拖进缓存缺口触发原生补数，也没有自然触发。
- 无声音回录。

验证结束后已恢复原曲、150.98 s、暂停、Hi-Res 请求、列表循环。

## Windows

实现说明、打包步骤、验证清单，以及暂缓的接认超时问题，见 [Windows 0.4.36](WINDOWS_GLOBAL_REVIEW_0.4.36.md)。

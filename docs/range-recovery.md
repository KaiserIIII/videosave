# 下载到一半，原文件换了怎么办？

**When the file changes halfway through a download**

[VideoSave](../README.md) · [中文版](../README.zh-CN.md) · [Run the tests / 运行测试](#replay)

Two 10 MiB files can share a URL and a length. If the server replaces the file while workers are fetching different byte ranges, every byte position can be filled and the result can still be corrupt.

两个文件可以同为 10 MiB，下载地址也完全相同。假如下载到一半时服务器换了文件，前一半来自旧版、后一半来自新版，最终文件长度仍然正确。只检查长度会漏掉这类损坏。

## What to keep after a failure / 出错后保留什么

| Observed response / 现场信号 | Decision / 处理 | Cost / 代价 |
| --- | --- | --- |
| No usable version marker / 缺少可靠版本标识 | Skip parallel ranges. With `stageFull`, fetch a fresh file over one connection. / 放弃并行分片，启用 `stageFull` 时改为单连接完整下载。 | Less parallelism / 放弃部分速度 |
| Connection reset, 503 or 429 / 断线、服务繁忙或限流 | Retry recoverable reads and respect the rate-limit delay. / 对可恢复的读取重试，遵守限流等待时间。 | More requests and waiting / 增加请求和等待时间 |
| Version changes or range request returns 200 or 416 / 版本变化或分片请求返回 200、416 | Reject the parallel result and discard its stale checkpoint. / 停止拼接，清理失效的检查点。 | Some bytes must be fetched again / 部分数据需要重新下载 |

Follow the Node transfer path in [range-prefetch.mjs](../tools/range-prefetch.mjs). `buildStrictValidator` prefers a strong ETag and accepts a valid Last-Modified date when necessary. `validRange` checks the 206 response, byte interval, size and validator. The worker in `prefetchRanges` handles a failed check. The server must supply truthful metadata. Two different bodies with the same reported date can evade a date-only check.

在 [Node 传输实现](../tools/range-prefetch.mjs) 中，先看 `buildStrictValidator` 如何选择强 ETag 或有效的 Last-Modified，再看 `validRange` 怎样核对 206 响应、字节区间、长度与版本，最后看 `prefetchRanges` 中的失败处理。仅有时间戳时，若两个版本的修改时间相同，客户端仍可能无法区分。这里的实验使用已知原始文件核对最终内容。

<a id="replay"></a>
## Replay locally / 本地复现

Run from the repository root with Node.js 24. No account, media URL or npm install is needed. The test server listens on loopback and serves synthetic bytes.

在仓库根目录用 Node.js 24 执行。测试使用本机回环地址和合成数据，无需账号、媒体链接或安装 npm 包。

```sh
node --test --test-name-pattern="P0 Range validator safety|survives repeated TCP resets|strict rate-limit Retry-After" tests/link-resilience-and-scaling.test.mjs
```

In [the test fixture](../tests/link-resilience-and-scaling.test.mjs), search for `etag-changed-same-size`. The second chunk request switches to a different body and ETag. A passing test means the parallel transfer returned `null` and no stale recovery entries remain. Compare it with `no-validator`, which checks the clean full-file fallback byte for byte.

在[测试文件](../tests/link-resilience-and-scaling.test.mjs)中搜索 `etag-changed-same-size`。从第二个分片请求开始，服务器切换内容和 ETag。测试通过意味着并行传输返回 `null`，恢复目录没有遗留条目。对照 `no-validator` 可以看到单连接回退的逐字节校验。

## Release measurements / 发布时的对照数据

The [recorded v1.3.2 and v1.3.3 comparison](compatibility-data/v1.3.3-resilience-comparison.json) covers four controlled local scenarios. These are individual observations. Timing depends on the fixture and host.

[两个版本的原始记录](compatibility-data/v1.3.3-resilience-comparison.json)包含四组本地受控场景。下表是各场景的一次记录，公网下载耗时会受站点和网络条件影响。

| Scenario / 场景 | v1.3.2 | v1.3.3 |
| --- | ---: | ---: |
| 32 MiB · healthy / 无故障 | 181 ms | 170 ms |
| 16 MiB · Last-Modified only / 仅时间戳，每连接限速 1.28 MiB/s | 15,898 ms | 2,021 ms |
| 24 MiB · 1 × 429, 3 × 503, 4 × TCP reset / 混合故障 | Aborted / 中止 | 1,402 ms ✓ |
| 16 MiB · one slow connection / 四路中一路降速 | 33,482 ms | 17,602 ms |

The separate [large-file run](compatibility-data/v1.3.3-large-file-integrity.json) verified four output hashes across 4.27 GiB. It measured file integrity under injected faults. The replay above exercises smaller cases and leaves both release reports unchanged.

另一次[大文件实验](compatibility-data/v1.3.3-large-file-integrity.json)共校验 4.27 GiB，四个输出文件的 SHA-256 均匹配。上方命令运行较小的回归用例，不会重写这两份发布记录。

[Report a reproducible issue / 反馈问题](https://github.com/KaiserIIII/videosave/issues/new/choose) · Include the version, mode, observable symptom and a public or synthetic example. Omit cookies, request headers and signed URLs. 请提供版本、使用模式、现象和公开或合成样例，移除 Cookie、请求头与签名链接。

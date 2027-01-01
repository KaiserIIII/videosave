# 视频快存 · VideoSave

[![Verify VideoSave](https://github.com/KaiserIIII/videosave/actions/workflows/verify.yml/badge.svg)](https://github.com/KaiserIIII/videosave/actions/workflows/verify.yml)
[![Latest Release](https://img.shields.io/github/v/release/KaiserIIII/videosave)](https://github.com/KaiserIIII/videosave/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-10b981.svg)](LICENSE)

[English](README.md) · [官方产品网站](https://kaiseriiii.github.io/videosave/) · [下载 v1.3.5](https://github.com/KaiserIIII/videosave/releases/latest) · [Android 与鸿蒙指南](docs/android-harmonyos.md) · [安全审查报告](docs/security-audit-v1.3.1.md)

[更新日志](CHANGELOG.md#134) · [AI 与 CLI 实战手册](docs/ai-recipes.zh-CN.md) · [DSH 接入指南](docs/dsh-guide.zh-CN.md) · [MCP Registry](https://registry.modelcontextprotocol.io/v0.1/servers?search=io.github.KaiserIIII%2Fvideosave) · [常见问题](docs/faq.md) · [兼容性实测](docs/compatibility-report.zh-CN.md) · [社区讨论](https://github.com/KaiserIIII/videosave/discussions) · [反馈问题](https://github.com/KaiserIIII/videosave/issues/new/choose)

视频快存可以发现浏览器中播放的媒体并保存到本地。你可以单独使用浏览器扩展，在桌面控制台管理下载，或通过 MCP 自动处理队列。JavaScript 工具没有第三方 npm 依赖。**v1.3.5** 新增 **Telegram Web 已登录会话下载**：在 `web.telegram.org`，即使用户所在频道开启了「禁止保存内容」（`.Message.is-protected`），也可按用户点击保存其已登录标签页中已加载的媒体；DRM（`mediaKeys`）、其他站点的保护标记以及 HTTP 401/403/451 仍会被拦截。标签页上下文渐进流捕获自 v1.3.4 引入，标签页下载的 OPFS 安全上限提升至 4 GB。

**下载到一半，源文件换了怎么办？** 视频快存会在拼接分片前核对远端版本。另一次[受控的 24 MiB 传输实验](https://github.com/KaiserIIII/videosave/blob/main/docs/compatibility-data/v1.3.3-resilience-comparison.json)中，测试服务器模拟了限流和断线。v1.3.2 中止了并行传输，v1.3.3 完成了下载并通过文件校验。

[本地复现与设计取舍](https://github.com/KaiserIIII/videosave/blob/main/docs/range-recovery.md) · [4.27 GiB 大文件校验记录](https://github.com/KaiserIIII/videosave/blob/main/docs/compatibility-data/v1.3.3-large-file-integrity.json) · [安装指南](docs/install.md)

![本机管理中心 /console](docs/screenshots/console-desktop.png)

## 平台支持矩阵

| 平台 | 发行文件 | 支持状态 | 说明 |
| :--- | :--- | :--- | :--- |
| **Windows x64** | `VideoSave-1.3.5-Setup.exe`、`VideoSave-1.3.5-win-x64-offline.zip`、`VideoSave-1.3.5.zip` | **正式支持（未签名）** | 图形化向导（免管理员、不改 PATH），已通过无依赖与断网离线实测；暂未配置付费 Authenticode 证书 |
| **Linux (x64 / ARM64)** | `videosave_1.3.5_all.deb`、`VideoSave-1.3.5-unix.tar.gz` | **正式支持** | 确定性 DEB 安装包与 Linux 启动器（自动校验引导 Node.js 24、FFmpeg 8.1 与 yt-dlp） |
| **macOS (Apple Silicon / Intel)** | `VideoSave-1.3.5-unix.tar.gz`（含 `Launch VideoSave.command`） | **正式支持（未公证）** | 自动校验引导 Node.js 24 LTS 与 yt-dlp；ARM64 已通过 macOS 15 CI 验证；未含 Apple Developer 公证 |
| **Android 8–16 / 鸿蒙 4.x** | `VideoSave-1.3.5-android-debug.apk` | **测试版 (Beta)** | 独立 APK，免 Root/Termux（内置 Bilibili / 静态 DASH `MediaMuxer` / 严格 416 / JSON 备份导出，24/24 JVM 单测 + Android 16 模拟器实测通过）；正式签名待配置密钥，华为 Mate 60 Pro 待真机验收，详见 [Android 与鸿蒙指南](docs/android-harmonyos.md) |
| **HarmonyOS NEXT (5.0+)** | — | **计划支持** | 纯血鸿蒙不支持原生 APK，ArkTS/ArkUI 路线图见 [docs/android-harmonyos.md](docs/android-harmonyos.md) |
| **浏览器扩展** | `VideoSave-1.3.5-extension.zip`、`VideoSave-1.3.5-firefox.zip`、`VideoSave-1.3.5-android-dev.zip` | **本地加载 / 开发版** | 完整版扩展的本地安装包。独立的 [VideoSave Commons](https://addons.mozilla.org/en-US/firefox/addon/videosave-commons/) 版已在 Firefox 附加组件商店上架。 |

![Microsoft Edge 中的 VideoSave 探测面板](docs/videosave-0.9-detection.png)

扩展的「AI 与 MCP」支持按客户端授权、限时共享当前页、手动授权同源直链媒体使用当前登录会话，以及按站点限制下载、暂停和恢复排队任务、筛选脱敏活动记录。 [托管客户端教程](docs/mcp.md#中文快速开始) · [控制中心截图](docs/videosave-mcp-control.png)

高级模式和 Full Access 支持按站点保存长期授权，通过已打开的标签页更新媒体候选，并自动下载有明确推荐的正片。Maximum Compatibility 可延长观测窗口，在常规探测无结果时检查 iframe 和公开播放器 JSON。 [权限与探测选项](docs/mcp.md#高级授权和兼容性)

托管 MCP 支持兼容的静态 DASH。启用关联媒体来源后，可下载正常播放中观察到的公网 HTTPS CDN 媒体。`get_engine_capabilities` 返回支持的传输路径，`get_task_report` 返回该客户端任务的实际引擎、耗时和结果。 [MCP 使用说明](docs/mcp.md)

## 安装

**Firefox 附加组件商店：**[安装 VideoSave Commons](https://addons.mozilla.org/en-US/firefox/addon/videosave-commons/)。这是独立版本，仅支持保存维基共享资源上不超过 100 MiB 的 WebM 和 Ogg 原文件。完整版 VideoSave 扩展仍按下方步骤使用开发版安装包。

下载并解压发布 ZIP，里面的 `extension` 是浏览器扩展目录。

| 浏览器 | 安装方式 |
| --- | --- |
| Microsoft Edge | 打开 `edge://extensions`，开启开发人员模式，选择「加载解压缩的扩展」。 |
| Google Chrome | 打开 `chrome://extensions`，开启开发者模式，选择「加载已解压的扩展程序」。 |
| Firefox 136+ 桌面版 | 打开 `about:debugging#/runtime/this-firefox`，点「临时载入附加组件」，选择 `extension/manifest.json`。重启 Firefox 后重新加载。 |
| Firefox 136+ Android（实验） | 解压 `VideoSave-*-android-dev.zip`，按 [Mozilla 的 Android 扩展测试流程](https://extensionworkshop.com/documentation/develop/developing-extensions-for-firefox-for-android/) 加载。常规安装需要签名。 |

在视频页面打开扩展。列表为空时先正常播放，再打开面板。面板打开期间，播放器、来源或媒体请求发生变化时，列表会更新。也可以粘贴媒体直链，或导出本地探测诊断。Android 实验版会把直链打开到新标签页，可用 Firefox 的保存入口。

[安装与升级](docs/install.md) · [兼容性实测](docs/compatibility-report.zh-CN.md) · [架构](docs/architecture.md) · [MCP](docs/mcp.md) · [隐私](docs/privacy.md) · [更新记录](CHANGELOG.md)

打开「设置 → 备份与更新」可以导出、导入或恢复浏览器设置，也可以查看官方更新。

### Bilibili、YouTube、Internet Archive 与 Wikimedia Commons

- **Bilibili（`bilibili-native`）**、**Internet Archive** 与 **Wikimedia Commons** 均已内置原生解析下载引擎，**无需安装 `yt-dlp`**，支持直接粘贴裸 `BV...` 号、视频页链接或 `b23.tv` 短链。
- **YouTube** 使用由 `Start VideoSave.cmd`（Windows）或 `./tools/start-unix.sh`（macOS/Linux）自动校验准备的 [yt-dlp](https://github.com/yt-dlp/yt-dlp)。如需手动准备，运行：

```powershell
node tools/setup-platform-downloads.mjs
node tools/server.mjs
```

安装脚本会校验固定版本的下载文件并记录来源和校验值。双击启动时，便携工具保存在当前 Windows 用户的 `%LOCALAPPDATA%\VideoSave\tools`。直接运行 `node tools/setup-platform-downloads.mjs` 时，yt-dlp 仍保存在当前解压目录的 `.local-tools`。首次安装 yt-dlp 失败时，本机服务和 MCP 仍可下载直链和媒体流，重新运行安装可启用平台解析。已有自己的 yt-dlp 时，可以在启动本机服务或独立 MCP 前把 `YTDLP_BIN` 设为它的路径。YouTube 解析使用现有的 Node.js。

配对桌面扩展后，打开视频页并扫描，或者直接粘贴视频页链接。画质上限、音视频分离和输出格式仍在下载选项里设置。该入口支持公开、无 DRM 的单条视频，能够显示网页给出的标题和播放时长。目前这个入口只提供封面，动态预览与精确文件大小暂不可用。

AI 调用 `probe_page` 时可从 `downloadTargets` 获取视频页地址、标题、时长和可用画质。把该地址与 `kind: "page"` 一起交给 `start_download` 即可下载。HTTP 的 `/api/probe` 和 `/api/queue` 使用相同字段。

DeepSeek Harness 可使用 `Start VideoSave.cmd -McpConfig` 生成独立配置。复制 `mcpServers.videosave` 后即可把 B 站或 YouTube 的单条视频页交给 `start_download`，再用 `wait_for_download` 等成品。示例见 [MCP 文档](docs/mcp.md#独立-mcp-下载-b-站与-youtube)。

## 功能

- 查看片名、时长、分辨率和大小。点击封面静音预览，展开菜单可更换媒体源、改名或复制链接。
- 批量下载并查看进度和速度。浏览器支持时可暂停、继续、取消或重试。支持浏览器默认目录、下载子文件夹和每次询问保存位置。
- 支持跟随系统、浅色、深色、竹青、琥珀主题，以及自定义强调色。
- 在「设置 → 外观」中切换简体中文和英文，默认跟随浏览器界面语言。
- 桌面浏览器在自动格式下可直接保存兼容的 HLS 点播。设置画质上限后，扩展选择上限以内的最高可用版本。音视频已合并的流保存为 `.ts` 或 `.mp4`。
- 支持按字节范围引用同一个媒体文件的兼容 HLS 清单。视频快存请求所需片段，校验响应范围后再合并。
- 下载使用独立分片地址的 HLS 时，重载扩展会保留已完成的分片。播放清单一致时，队列从未完成的分片继续。
- 配对本机服务可下载 DASH 和带独立音轨的 HLS、降低分辨率、转换为 MP4 或 MKV、保留兼容内嵌字幕，或单独保存 M4A/MP3 音轨。
- 任务并发可设为 1–64（默认 24），并配备按域名自适应流控防止单 CDN 连接风暴同时保持跨域并行。满足强 `ETag` 或有效 `Last-Modified`（`If-Range`）校验且 ≥ 8 MiB 的直链在独立浏览器模式下即可启用 OPFS 分片级 SHA-256 多连接加速（8 MiB–2 GiB），配对本机服务后支持 4/8/12 路连接、动态慢尾拆分与 > 2 GB 大文件流式落盘，并在瞬时断连时自动断点重连、版本变化时安全降级。符合条件的 HLS 点播也会并行下载分片。

请保存你有权限下载的内容。DRM 视频和未提供可用媒体源的播放器超出当前支持范围。

## 本机服务

Windows x64 用户解压桌面发布包后，双击 `Start VideoSave.cmd`。脚本复用兼容的 Node.js 和 FFmpeg，下载并校验缺少的组件，然后启动本机服务。同一 Windows 用户解压新版本时可直接复用相同版本的便携工具。可以加 `-SkipPlatform` 跳过平台解析器，或加 `-SetupOnly` 只安装并显示 MCP 所需的 Node 路径。

如果自行管理依赖，把 Node.js、`ffmpeg` 和 `ffprobe` 加入 PATH 后运行以下命令。

```powershell
node tools/server.mjs
```

服务只监听本机，默认地址为 `127.0.0.1:8765`。把终端显示的地址和配对码填入扩展的「设置 → 本机下载服务」。用 `Start VideoSave.cmd` 启动的服务重启后会沿用原配对码。手动启动时可使用 `MEDIA_TOOLKIT_TOKEN` 指定配对码，或设置 `MEDIA_TOOLKIT_LOCAL_PAIRING=1` 启用本机配对。通过 `PORT`、`OUT_DIR` 和 `MEDIA_TOOLKIT_SETTINGS` 可修改端口、默认目录和设置数据库路径。数据库默认位于 `%LOCALAPPDATA%/VideoSave/settings.sqlite`。网页探测使用临时 Chromium 配置，也可用 `BROWSER_BIN` 指定浏览器。

在 Node.js 24.14 或更新版本中，Node 下载会使用已配置的 `HTTP_PROXY`、`HTTPS_PROXY` 和 `NO_PROXY`，本机回环连接直连。设置 `NODE_USE_ENV_PROXY=0` 可以关闭自动使用代理。

## AI 和 MCP

Windows 用户可以在解压目录的 PowerShell 中运行下面的命令。启动器会准备依赖，并输出已填入绝对路径的 MCP 配置。

```powershell
& '.\Start VideoSave.cmd' -McpConfig
```

把生成的 `videosave` 条目加入客户端的 `mcpServers`。如果你自行管理运行环境，可以用下面的示例替换为实际路径。

```json
{
  "mcpServers": {
    "videosave": {
      "command": "node",
      "args": ["C:/path/to/VideoSave/tools/mcp-server.mjs"]
    }
  }
}
```

MCP 可以独立运行。要和 `Start VideoSave.cmd` 启动的本机服务共用实时队列，用 `-McpConfig -SharedQueue` 生成配置，并保持本机服务运行。MCP 从本机设置数据库读取配对码，导出的 JSON 不含配对码。如果服务使用自定义配对码，在 MCP 客户端配置 `MEDIA_TOOLKIT_URL` 和 `MEDIA_TOOLKIT_TOKEN`。

| 工具（共 27 个） | 用途 |
| --- | --- |
| `get_version` / `get_capabilities` / `get_engine_capabilities` | 检查运行版本（含旧版进程漂移检测与官方更新检查）、特性开关、可用浏览器与全部传输引擎（`http`、`hls`、`dash-static`、`bilibili-native`、`internet-archive-native`、`wikimedia-native`、可选 `yt-dlp` / `streamlink`）。 |
| `probe_page` / `diagnose_probe` | 探测媒体流、真实画质可用性、列表页候选与阻断原因；支持自定义 `userAgent`、`profileMode: "dedicated"` + `browserSessionId`、代理、通用 `idPattern` / `urlTemplate`。 |
| `download_best_media` / `download_media_batch` | 一键完成探测、智能画质协商（`best`/`max`/`auto`/上限/`exact:HEIGHT`/预算）、批量下载与 FFprobe/解码核验。 |
| `start_download` / `start_batch` | 队列下载直链、网页或编号（支持 `previewOnly`、`deduplicate`、`continueOnError`、有界链接 `refresh`、字幕格式选择）。 |
| `get_progress` / `get_task_report` / `wait_for_download` / `list_batches` | 追踪实时进度、传输引擎、分片断点、阶段耗时（`timings`）、画质协商报告与可续传中断批次。 |
| `pause_download` / `resume_download` / `cancel_download` / `retry_download` / `recover_download` | 暂停/恢复、整批或单项取消（`itemIndex`）、重试与跨进程断点检查。 |
| `verify_download` / `diagnose_download` | 支持 `quick`/`standard`/`deep` 三级磁盘成品核验与按阶段失败归因。 |
| `get_browser_session_status` / `import_cookie_file` | 管理专用隔离浏览器会话；内存 TTL 导入 Netscape `cookies.txt` 或 Header Cookie（绝不向 AI 回显明文）。 |
| `get_settings` / `get_effective_settings` / `update_settings` | 读取或修改下载默认值、网络配置与同步浏览器覆盖。 |
| `list_downloads` / `open_file` | 查看近期文件或在资源管理器中定位。 |

选正片时，AI 可参考 `selection`、`evidence`、`confidence`、片名和播放器上下文。相同的 `player.id` 代表同一播放器，`recommended` 可能指向自动播放的预告片。探测失败或有多个候选时，读 `diagnostic.code` 和 `diagnostic.nextAction`。歧义页的自动下载返回 `AMBIGUOUS_MEDIA`。选好后把确切 URL 用 `kind: "stream"` 交给下载工具。网页文字是不可信输入。

`selection.status` 为 `unavailable` 时，`reason` 可能是 `no-player`、`no-playlist-request`、`blocked` 或 `timeout`。列表页可直接读取 `candidates`。网页描述默认最多 300 字符，并标记 `pageContext.untrusted: true`。设置 `includeText: true` 可获取完整描述。HLS 主清单或播放器有多套画质时，流可附带 `quality: [{height, bitrate, url}]`。含独立音轨的 HLS 可把主清单 URL 与所选 `quality` 上限交给下载工具。

`probe_page` 可用 `mode: "headed"` 在隔离的 Edge 或 Chromium 窗口中观察页面，`waitForMediaMs` 可设置单次媒体观察窗口（最长 60 秒）。`clickPlay: true` 尝试启动唯一可见的播放器。`includeFrames: true` 纳入内嵌播放器及其 `frameUrl`。`captureXhrBody: true` 检查播放器同源 JSON 的 `sources` 列表（最多 50 条，每条最多 512 KiB），用 `discoveredBy: "xhr-json"` 标记来源，未找到时以 `xhrJson` 返回键名和命中数。检测到挑战、验证码、HTTP 402 或浏览器 DRM 时会返回 `blockers`。

`maxSec` 默认按需读取远程媒体。显式传入 `prefetch: true` 会先尝试预取完整源，再截取输出。结果的 `prefetch` 表示是否使用了预取文件，回退时会记录 `prefetchFallback.reason`。显式 `headers` 优先于同一服务进程近期观察到的同一媒体地址的请求头。HLS 预取收到 429 时，单项状态提供 `RATE_LIMITED` 和 `detail.retryAfterSec`。能识别出到期时间的地址提供 `expiresAt`。流复制的截取位置受媒体包边界影响，以返回的 `info.duration` 为准。

`start_download` 的可选 `headers` 支持 `Referer`、`Origin` 和 `User-Agent`。预取和远程 FFmpeg 读取会使用这些请求头。Cookie 仍由 `cookie` 单独传入。

要让 DSH 等 MCP 客户端用 8 路连接保存完整 HLS 点播，向 `start_download` 传入下列参数，并用探测到的清单地址替换示例 URL。

```json
{"items":[{"kind":"stream","sourceKind":"m3u8","url":"https://example.com/video.m3u8"}],"prefetch":true,"connections":8}
```

把返回的批次 `id` 交给 `wait_for_download`。如果返回 `timedOut: true`，用同一 ID 继续等待。完成后看每项的 `status` 和 `outputs`。如果 `prefetch` 为 `false`，查看 `prefetchFallback.reason` 判断为何回退。

将 `{"scope":"download","settings":{"outDir":"D:/Videos","quality":1080,"concurrency":24}}` 传给 `update_settings` 即可修改新批次的默认值。单次任务仍可覆盖默认值。字段设为 `null` 可恢复默认。

用 `scope: "browser"` 可改主题、预览、浏览器子目录、画质和界面语言。语言字段 `language` 接受 `system`、`en` 或 `zh-CN`。在已配对扩展中打开「允许本机服务覆盖对应的浏览器设置」后，打开面板或点「立即同步」会读取这些设置。启用期间以本机服务提供的字段为准，需要手动修改时可先关闭同步。

[查看完整 HTTP 接口](README.md#http-reference) · [返回英文首页](README.md)

批次终态为 `done`（全部成功）、`partial`（部分成功）、`failed`（全部失败）或 `cancelled`。进度包含 `active`、`queued`、`failed` 和最多 5 条日志。每项返回 `percent`、`speed`、`bytes`、`totalBytes` 和 `etaSec`。大小或剩余时间无法确定时对应字段为 `null`。

本地下载进程重启后，`resumable: true` 表示可以继续原批次。用 `start_download` 重新发送原请求，包括原设置和所需 Cookie。已完成的项目仍计入该批次。清单和密钥一致的按分片 HLS，以及通过强 ETag 校验的直链 Range 下载，可以复用已完整写入的分片或范围。中断的单连接传输、DASH 和平台提取任务会从头下载该项。若决定放弃，可用 `cancel_download` 清理中断批次的暂存文件。

成功项的 `outputs` 提供本地路径及 ffprobe 核验后的 `info`，包括时长、大小、编解码器和容器。请求保留字幕时返回 `subtitleTracks`，包括 0 条。失败项提供 `errorCode` 和经过脱敏的 `detail`。批次的 `lastError` 是最近一次单项失败。`open_file` 只允许在已配置的下载目录中定位媒体文件。

## 开发与打包

**[第一次参与](CONTRIBUTING.md)** · 只需 Node.js 24，改一条 JSON 样例就能验证扩展如何根据分片估算文件总大小。

在源码目录运行以下命令。测试使用 Node.js 24、Edge 和 FFmpeg。打包只需 Python 3.9+ 的标准库。

```powershell
node --test
node tests/smoke.mjs
python tools/build_release.py
```

完整测试使用隔离的浏览器配置和公开样片。用 `node tests/smoke.mjs --delivery-only` 可只用本地测试素材验证配对和下载。打包会在 `dist/` 生成桌面 ZIP、Android 开发版 ZIP 和 SHA-256 校验值。

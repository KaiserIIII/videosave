# Changelog

## 1.3.5

- **Telegram Web Signed-In Session Capture (Restrict Saving Content chats) (`extension/media.mjs`, `extension/tab-download.mjs`, `extension/locale.mjs`)**:
  - On `web.telegram.org`, Telegram marks every message of a "Restrict Saving Content" chat with `.Message.is-protected` and hides the viewer's download/forward actions. v1.3.4 treated those markers as `restricted-content` and returned no downloadable candidates. v1.3.5 now lets the user save media that is already rendered in their own signed-in Telegram Web tab: both the page scan and the runtime tab-stream/blob probes skip Telegram's restriction markers on this host only, so progressive `/a/progressive/document…` streams, `/k/stream/…` streams, and cached `blob:` videos can be downloaded through the normal popup button.
  - Scope is strictly limited: DRM (`video.mediaKeys`) remains blocked everywhere; all non-Telegram sites keep the full `.no-forwards` / `.is-protected` / `.protected-content` / `data-protected` refusal; HTTP 401/402/403/407/410/451 responses remain denied; same-origin + tab-ID binding, filename sanitization, magic-byte container validation, and OPFS cleanup are unchanged. No new permissions, no credential or cookie access, and no additional network interception were added — the extension only reads the page context the user already has open.
  - Raised the tab-context download OPFS safety cap from 2 GiB to **4 GiB** (`MAX_OPFS_BYTES`) so large Telegram Web videos (the channel sample includes a 2,150,491,455-byte clip) fit; storage quota checks and the 64 MiB non-ranged limit are unchanged.
  - **4 MiB Windows with 4-Way In-Tab Part Batching (`extension/tab-download.mjs`)**: for Service Workers that clamp each `206` response to one 512 KiB MTProto part (Telegram Web A), `readTabChunkInPage` now fills a 4 MiB window (8 parts) using up to 4 concurrent in-tab Range fetches and returns one combined chunk. This cuts scripting-IPC and OPFS/manifest round-trips by up to 8×; in the live run it held roughly 1.6–2.5 MiB/s (about 2.0 MiB/s average, versus roughly 0.6–1.4 MiB/s sequential during probing). Servers that honour a full Range request keep the original single-response path unchanged.
  - **Automated real-Edge E2E (`tests/telegram-protected-downloads.test.mjs`)**: serves an HTTPS fixture at the real `web.telegram.org` hostname (host-resolver mapping + self-signed test certificate), uses a real page Service Worker with 512 KiB clamped `206` responses, renders two `.Message.is-protected` videos, clicks both download buttons in the extension popup sequentially, and verifies both saved files byte-for-byte with SHA-256 plus FFprobe (640×360 H.264 video + AAC audio), zero direct HTTP hits to the virtual progressive paths, and clean OPFS teardown.
- **Documentation**: README (EN / zh-CN), install guide, console badge, Android manifest versionName, and packaging manifests now reference version 1.3.5. The README now describes the host-scoped Telegram signed-in session behaviour instead of claiming all `restricted-content` is refused.

### 1.3.5 Manual Live Verification (Telegram Web A, signed-in)

- Downloaded two real videos from a `web.telegram.org/a/` channel whose messages all carried `.Message.is-protected`, through the v1.3.5 extension with the page Service Worker serving 512 KiB-clamped `206` responses:
  - `document5890807161272934938.mp4`: **993,651,750 bytes**, 1:50:31.77, H.264 1920×1080 30 fps + AAC stereo 44.1 kHz, SHA-256 `8e640ba51861cb9a0e87e889ddac3b72b130b5acf4753fe4974fc16f5f0f9f48`, downloaded through the popup download button in 8 min 14 s.
  - `document6149754862717378413.mp4`: **391,510,957 bytes**, 23:53.35, H.264 1920×1080 30 fps + AAC stereo 44.1 kHz, SHA-256 `bac36f0987e873e7dac8d0605092f6a5cbffdf7039cb61dc672176e8b9d6b038`, downloaded via the extension's tab-bound media queue in 3 min 08 s.
  - Both jobs ended `state=done` and `tabBound=true` with `tabOrigin=https://web.telegram.org`; `chrome.downloads` reported both files `complete` with exact byte counts; FFprobe parsed the complete container and `ffmpeg -sseof -4 … -f null -` decoded the tail of both files with exit code 0; `tab-downloads` OPFS was empty afterwards.

### 简体中文

- **Telegram Web 已登录会话下载（支持「禁止保存内容」频道）**：针对 `web.telegram.org` 上 Telegram 为受限频道消息添加的 `.Message.is-protected` 标记与隐藏的下载/转发按钮，v1.3.4 会判定为 `restricted-content` 而没有任何可下载条目。v1.3.5 允许用户保存自己已登录 Telegram Web 标签页中已经加载的媒体：页面扫描、标签页流运行时探针与缓存 `blob:` 探针仅在该主机跳过 Telegram 的限制标记，因此 `/a/progressive/document…`、`/k/stream/…` 与缓存 `blob:` 视频可通过弹窗下载按钮直接保存。
  - 范围严格受限：DRM（`video.mediaKeys`）在任何站点仍被拦截；所有非 Telegram 站点继续执行 `.no-forwards` / `.is-protected` / `.protected-content` / `data-protected` 全套拒绝策略；HTTP 401/402/403/407/410/451 仍拒绝；同源 + 标签页 ID 绑定、文件名清理、魔数容器校验与 OPFS 清理保持不变。没有新增权限，不读取凭据或 Cookie，不增加网络拦截——扩展只读取用户已经打开的页面上下文。
  - 标签页下载的 OPFS 安全上限从 2 GiB 提升至 **4 GiB**（`MAX_OPFS_BYTES`），以容纳较大的 Telegram Web 视频（本次频道样本中有一条 2,150,491,455 字节的视频）；磁盘配额检查与 64 MiB 非分段上限不变。
  - **4 MiB 窗口 + 标签页内 4 路分片并发（`extension/tab-download.mjs`）**：对于每个 `206` 响应截断为单个 512 KiB MTProto 分片的 Service Worker（Telegram Web A），`readTabChunkInPage` 现在用最多 4 个并发的标签页内 Range 请求填满 4 MiB 窗口（8 个分片），再一次性返回合并块；脚本 IPC 与 OPFS/manifest 往返最多减少 8 倍，本次真实频道实测吞吐约 1.6–2.5 MiB/s（均值约 2.0 MiB/s，顺序探测时约 0.6–1.4 MiB/s）。对一次 Range 请求直接返回完整区间的服务器，仍走原有单响应路径，行为不变。
  - **真实 Edge 自动化 E2E（`tests/telegram-protected-downloads.test.mjs`）**：在真实 `web.telegram.org` 主机名上提供 HTTPS 夹具（host-resolver 映射 + 自签名测试证书），使用真实页面 Service Worker 输出 512 KiB 截断的 `206` 响应，页面包含两条 `.Message.is-protected` 视频；测试依次点击扩展弹窗中的两个下载按钮，对两个落盘文件做 SHA-256 逐字节校验和 FFprobe 校验（640×360 H.264 视频 + AAC 音频），并断言虚拟渐进路径零直接 HTTP 命中、OPFS 完全清理。

## 1.3.4

- **Tab-Context Service-Worker & Direct-Blob Authorized Media Capture (`extension/tab-download.mjs`, `extension/media.mjs`, `extension/downloads.mjs`, `extension/popup.mjs`, `extension/hls-file.mjs`, `extension/detection.mjs`)**:
  - **Page Service-Worker Progressive Streams (Telegram Web A `/a/progressive/...`, Telegram Web K `/k/stream/...`, and modern PWAs)**: Detects authorized same-origin `<video>` streams served exclusively by a page's active Service Worker and streams them chunk-by-chunk from the active tab directly into disk-backed OPFS (`tab-downloads`) before saving via `chrome.downloads` — fixing HTTP 404 failures when the extension Service Worker or paired local companion attempts to fetch virtual page-SW URLs directly. Handles clamped/aligned HTTP `206 Partial Content` responses (such as Telegram Web's 512 KiB MTProto chunks), non-ranged `200 OK` SW responses (up to 64 MiB), `Content-Disposition` & Web K JSON `fileName` extraction, OPFS pause/resume checkpoints, and zero-residue OPFS teardown on completion, failure, cancel, or tab close.
  - **Direct Non-MSE `blob:` `<video>` Capture**: Probes same-origin `blob:` `<video>` URLs via fast header sniffing inside the originating tab to distinguish direct media blobs (e.g., cached Telegram Web videos and web-app exports) from MSE `MediaSource` buffers (leaving existing HLS/DASH `opaquePlayer` detection untouched), streaming verified blobs via zero-copy `blob.slice()` into OPFS with minimal RAM usage.
  - **Strict Access-Control & Content-Protection Boundaries (Non-Bypass by Design)**: Explicitly detects `Restrict Saving Content` / `noforwards` / protected-content markers (`.no-forwards`, `.is-protected`, `.protected-content`, `[data-protected="true"]`, Telegram Web restricted MediaViewer state, and DRM `mediaKeys`) both at scan time and at runtime inside `tab-download.mjs`, reporting a clear `restricted-content` diagnostic without bypassing site restrictions. Enforces strict same-origin + tab-ID binding, zero `window.postMessage` attack surface, zero new browser permissions, and magic-byte container validation (rejecting HTML/XML/JSON error pages even when `Content-Type` claims `video/mp4`).
  - **Partial Response Size Validation (`extension/media.mjs`, `tests/fixtures/response-sizes.json`)**: The extension now ignores file-size estimates from reversed or out-of-bounds byte ranges and from partial responses with contradictory lengths.
  - **Real Browser E2E Verification (`tests/tab-stream-and-blob.test.mjs`)**: Added portable unit assertions (Linux/macOS/Windows CI) plus real Microsoft Edge E2E verification covering 512 KiB-clamped SW `206` progressive streaming (with paired companion active and 0 origin HTTP hits), non-ranged `200` SW streaming, direct non-MSE `blob:` byte-for-byte SHA-256 + FFprobe verification, protected-content refusal (both scan and forced-enqueue runtime block), cross-origin rejection, disguised HTML 206 rejection, and clean OPFS teardown.

### 简体中文

- **标签页上下文 Service Worker 与直链 `blob:` 授权媒体捕获（v1.3.4）**：
  - **页面 Service Worker 虚拟视频流支持（适配 Telegram Web A `/a/progressive/...`、Web K `/k/stream/...` 及同类现代 PWA）**：自动识别仅存在于网页自身 Service Worker 内的同源 `<video>` 媒体流，即使已配对本机服务也不会误发到本机导致 404，而是直接在当前标签页上下文按分片读取并流式落盘至 OPFS（`tab-downloads`）后保存；完整兼容 512 KiB 截断/对齐的 HTTP `206` 分片响应、无 Range 的 `200 OK` 响应、Telegram Web K JSON 文件名与 `Content-Disposition` 标题提取、暂停/断点续传以及完成/取消/关闭标签页后的零残留清理。
  - **非 MSE 直链 `blob:` 视频捕获**：仅在原始标签页内对非受保护的同源 `blob:` `<video>` 执行轻量文件头魔数探针，精准区分真实视频 `Blob` 与 HLS/DASH 所用的 MSE `MediaSource`（完全不干扰既有 HLS/DASH 探测），通过零拷贝 `blob.slice()` 分片落盘保存，低内存占用且逐字节一致。
  - **严格访问控制与受保护内容边界（绝不绕过限制）**：在扫描与运行时双重检测 `Restrict Saving Content` / `no-forwards` / `is-protected` / `data-protected`、Telegram Web 受限媒体查看器及 DRM `mediaKeys`，遇到受保护频道或内容时诚实拦截并提示 `restricted-content`，绝不绕过站点保存限制；强制同源与标签页绑定，零新增扩展权限，零 `postMessage` 注入面，并严格拦截伪装为 `video/mp4` 的 HTML/XML/JSON 错误页。
  - **分片响应大小严格校验**：浏览器扩展不再采信倒序、越界或长度互相矛盾的分片所报告的文件总大小。

## 1.3.3

- **Download Resilience — Standalone Multi-Connection Acceleration, Auto-Reconnect, Adaptive Flow Control & Dynamic Slow-Tail Scheduling**:
  - **Standalone Browser Multi-Connection Range Accelerator (`extension/range-download.mjs`, `extension/hls-file.mjs`)**: Enables disk-backed OPFS multi-connection HTTP Range acceleration (8 MiB–2 GiB) for direct media links even without pairing the local companion, with per-chunk SHA-256 verification, user pause/resume, Service Worker restart recovery, offline-to-online waiting, `QuotaExceededError` cleanup, and zero-residue OPFS teardown on completion, failure, or cancel.
  - **P0 Strict RFC 9110 Validator Integrity (`extension/range-download.mjs`, `tools/range-prefetch.mjs`)**: Mandates either a strong `ETag` or a valid `Last-Modified` HTTP-date (`If-Range`) before parallelizing or resuming ranges — forbids unsafe size-only stitching. Detects same-size content changes, changed or disappearing `ETag`/`Last-Modified` headers, HTTP `200`, and HTTP `416` mid-transfer, immediately wiping partial checkpoints and falling back cleanly to single-connection full downloads so versions never mix.
  - **Automatic Browser Interruption Reconnect & Adaptive Per-Host Concurrency (`extension/downloads.mjs`, `extension/popup.mjs`, `extension/locale.mjs`)**: Automatically resumes recoverable `NETWORK_*`/`SERVER_*`/`CRASH` browser download drops (`canResume: true`) with decorrelated jittered exponential backoff (up to 8 no-progress retries, resetting on >= 256 KB forward progress), refreshes half-open 0 B/s stalled sockets via `pause → resume`, wakes immediately on `online`, and enforces a dynamic per-host concurrency governor (capping single-CDN bursts to prevent connection storms while keeping cross-host downloads running up to the global concurrency limit). Permanent errors (`USER_CANCELED`, `FILE_NO_SPACE`, `SERVER_FORBIDDEN`, `SERVER_UNAUTHORIZED`, etc.) fail immediately with zero retry spam.
  - **Dynamic Slow-Tail Scheduling, Rate-Limit Compliance & Proxy Compatibility (`tools/range-prefetch.mjs`, `tools/hls-prefetch.mjs`, `tools/rate-controller.mjs`)**: Adds IDM-style dynamic range tail splitting (Work-Stealing) and peer-relative degraded-route eviction (distinguishing uniformly low-bandwidth steady networks from single degraded sockets to prevent needless reconnects), shared per-host `429 Retry-After` backoff barriers that suppress tail splitting/hedging while throttled, immediate termination on HTTP `401/402/403/407/410/451` and Cloudflare challenges, proxy-safe `http.globalAgent` routing with `Connection: close` retry sockets, and up to 2 concurrent HLS tail hedges.
  - **Verified Large-File Integrity & Controlled `v1.3.2` vs `v1.3.3` Comparison**:
    - Verified **4.27 GiB** of fault-injected controlled local transfers (`docs/compatibility-data/v1.3.3-large-file-integrity.json`): concurrent 500 MiB (`Last-Modified`) + 700 MiB (`ETag`), 1 GiB, and **2.1 GiB (`2,254,450,745` bytes, > 2 GB)** with 4/4 exact byte-for-byte SHA-256 matches, max peak RSS **161.1 MiB**, and <= 0.0001% duplicate bytes.
    - Controlled `v1.3.2` vs `v1.3.3` comparison (`docs/compatibility-data/v1.3.3-resilience-comparison.json`): identical baseline throughput on healthy strong-ETag files (170 ms vs 181 ms, 9 requests), 100% fault-storm recovery vs `v1.3.2` failure, safe `Last-Modified`-only CDN parallelization, and controlled slow-tail recovery without claiming universal public-site speedup multipliers.
  - **Packaging & Store Safety**: Synchronizes BOM-free Winget (`RelativeFilePath: VideoSave-1.3.3\Start VideoSave.cmd`), Scoop, Homebrew, and MCP Registry manifests; leaves the separate `VideoSave Commons 1.0.0` browser store candidate package untouched.

### 简体中文

- **下载可靠性全面升级（v1.3.3 — Download Resilience）**：
  - **独立浏览器多连接加速（`extension/range-download.mjs`）**：未配对本机服务时，对 8 MiB–2 GiB 且提供可靠 RFC 9110 校验器的直链媒体自动启用基于 OPFS 落盘的多连接并发下载，支持分片级 SHA-256 断点、用户暂停/继续、Service Worker 重启恢复、断网自动等待与取消/失败零残留清理。
  - **P0 严格资源身份校验**：强制要求强 `ETag` 或有效 `Last-Modified`（`If-Range`），严禁仅凭文件大小并行拼接或跨进程续传；遇到同大小换版、`ETag`/`Last-Modified` 变化或消失、HTTP `200`/`416` 时立即清理旧分片并安全降级为单连接完整下载。
  - **自动断点重连与按主机动态流控（`extension/downloads.mjs`）**：可恢复浏览器中断（`canResume: true`）自动按抖动指数退避调用 `downloads.resume()`（推进 ≥ 256 KB 自动重置计数），半开 0 B/s 停滞链路自动刷新重连，按域名动态限制单 CDN 并发防止连接风暴且不阻塞跨域并发；权限拒绝与磁盘空间不足立即终止不空转。
  - **动态慢尾拆分、严格限流遵守与代理兼容（`tools/range-prefetch.mjs`、`tools/hls-prefetch.mjs`、`tools/rate-controller.mjs`）**：新增空闲高速 Worker 动态拆分滞后区间与基于同伴基准的劣化链路驱逐（区分长期低带宽稳态网络与单路劣化连接，避免无谓重连），全 Worker 共享 `429 Retry-After` 退避并在限流期抑制拆分/对冲，保留原生 `HTTP_PROXY` 代理兼容。
  - **实测证据与透明边界**：完成 500 MiB + 700 MiB 并发、1 GiB 及 2.1 GiB（> 2 GB）共 4.27 GiB 故障注入大文件 SHA-256 校验（峰值内存 ≤ 161.1 MiB），并产出 `v1.3.2` vs `v1.3.3` 同条件对照数据（仅代表受控故障/校验场景，不宣称全网通用加速倍率）。

## 1.3.2

- **Stability Patch (Browser & XHR-JSON Probe Reliability; Tag-Immutability Patch over Unpublished `v1.3.1` Tag)**:
  - During the `v1.3.1` tag release pipeline (`46137161872`, job `140954910940` on `9d329c7`), two browser-timing race conditions failed on `windows-2025` (`tests/browser-hls.test.mjs:167` `ReferenceError: chrome is not defined` and `tests/mcp-selection.test.mjs:290` `xhr-json` response settlement). Rather than overwriting or moving the pushed `v1.3.1` tag, this minimal patch ships both fixes as `v1.3.2` with zero new features.
  - **`tools/media-source.mjs`**: Separated bounded response-body settlement from the `waitMs` observation window — tracks already-received `inFlightBodyRequests` (`Network.responseReceived` → `Network.loadingFinished`, up to 1.5s) and settles `pendingBodies` (`Network.getResponseBody` with 1 bounded 60ms retry, up to 2.0s) so already-started XHR/Fetch JSON and manifest reads are not truncated under heavy load while preserving all sensitive-field redaction guarantees.
  - **`tests/browser-hls.test.mjs`**: Unconditionally waits for MV3 `service_worker` extension bindings (`chrome.storage.local`, `chrome.downloads`, `chrome.runtime`) with worker-restart rediscovery before calling Chrome extension APIs (previously gated behind `if (endpoint)`).
  - **Includes all `v1.3.1` Final Polish improvements below**: Bilibili quality negotiation consistency (11/11 verified public samples), Android 16 Emulator E2E & 24/24 JVM self-tests, unified verification levels, Linux FFmpeg 8.1.3 auto-bootstrap, hardened DSH-12, and CI doc-consistency gate. All prior baseline evidence (`docs/compatibility-data/v1.3.1-*.json`) and transparency disclosures remain unchanged.

## 1.3.1

- **P0 — Bilibili Quality Negotiation Consistency, Subtitles & Multi-P Safety (`tools/quality-negotiator.mjs`, `tools/bilibili-adapter.mjs`, `tools/media-downloads.mjs`)**:
  - Resolved the `v1.3.0` quality negotiation reporting bug where `selectBilibiliVideoTrack` missed `spec.height` and Bilibili's nominal `durl` `qn=64` inflated lower-resolution sources (e.g. `512×384` reported as `720p`). Now delegates directly to `negotiateQuality`, clamps nominal `durl` heights using true `view.data.dimension` + DASH pixel heights, and reconciles every completed task's `qualityNegotiation` (`requestedQuality`, `availableQualities`, `declaredQuality`, `selectedQuality`, `actualQuality`, `fallbackApplied`, `fallbackReason`, `verificationLevel`, `verificationStatus`) against post-FFprobe ground truth.
  - Enforced strict `exact:HEIGHT` rejection (`QUALITY_UNAVAILABLE`) when exact height cannot be satisfied — never silently downgrading. Eliminated wasted FFmpeg downscaling on Bilibili (34-minute `BV1xx411c7mD` dropped from 19.16s to 4.09s).
  - Upgraded Bilibili subtitle handling: structured `item.subtitles` report with language filtering (`subtitleLanguages`), validated WebVTT & SRT sidecar generation (`subtitleFormat: vtt|srt|both`) plus `mov_text` container embedding on both DASH and `durl` paths, and explicit `none-available` / `login-required` status when no public subtitles exist *(VTT/SRT conversion and `mov_text` embedding are verified in controlled unit tests; anonymous public Bilibili test samples returned `none-available`, so public subtitle artifact download is not yet verified)*.
  - Added Multi-P safety (`partSelection` defaulting strictly to `current` P so single-URL downloads never unexpectedly explode into hundreds of episodes; explicit `selected`/`all` with safety cap).
  - Tightened HTTP error boundaries: non-standard Bilibili HTTP `567` and `401/402/403/412/451` strictly abort as `MEDIA_ACCESS_RESTRICTED` without mirror rotation; official `backup_url` failover applies exclusively to RFC transient 5xx/408 failures.
- **P0 — Android Reliability Hardening, Android 16 Emulator E2E & Debug→Release Migration (`android/`, `tools/build_android_apk.py`, `docs/android-harmonyos.md`)**:
  - Upgraded `DownloadService.java` with per-task cancellation (cancelling one item never halts queued items), immediate I/O & `MediaMuxer` stop on cancel/pause, duplicate active URL guard, 48h stale staging cache pruning, immediate cache cleanup on cancel/fatal error, and stricter `MediaExtractor` track verification.
  - Fixed `BilibiliResolver.java` nominal `durl` height clamping, added bare-BV batch intake, dynamic version display, APK signing certificate SHA-256 display, and **Export History Backup (JSON)** (`Downloads/VideoSave/videosave-backup.json`) so Debug-APK users can upgrade to future release-signed APKs without losing history.
  - Expanded `AndroidCoreSelfTest.java` to 24 JVM assertions and verified live end-to-end execution (install, `android:exported="false"` security check, Static DASH `MediaMuxer` MP4 muxing, HTTP MP4 download, fake XML rejection, zero crashes, and real UI screenshots) on **Android 16 Emulator (`android-36.1`)**.
- **P0 — Unified Verification Levels, Hardened DSH-12, Unix FFmpeg Auto-Bootstrap & Automated Consistency Gate**:
  - Added explicit `verificationLevel` (`quick` | `standard` | `deep`) in `tools/media-source.mjs` and `verify_download` so header/FFprobe checks are never misrepresented as full decode; added per-phase `timings` (`downloadMs`, `muxMs`, `verifyMs`) and SQLite WAL mode (`tools/download-history.mjs`).
  - Enhanced `tools/fs-audit-monitor.mjs` with dynamic newly-created subdirectory watching on Linux and explicit `auditBoundary` disclosure; DSH-12 remains transparently marked pending independent user re-verification.
  - Upgraded `tools/start-unix.sh` to auto-bootstrap SHA-256-verified **FFmpeg & FFprobe 8.1.3** on Linux x64/ARM64 alongside Node 24 & `yt-dlp`.
  - Added `tools/check_doc_consistency.mjs` (wired into CI), `tools/sync_packaging_checksums.mjs`, `tools/extract_release_notes.mjs` (curated GitHub Release notes), `docs/security-audit-v1.3.1.md`, `docs/launch-kit.md`, and same-concurrency (8 conn vs 8 conn) + 60ms high-latency competitor benchmarks.

## 1.3.0

- **Native Built-In Bilibili Engine (`tools/bilibili-adapter.mjs`, `tools/platform-downloads.mjs`) — 11/11 Real Public Samples Verified (100%)**:
  - Solved the `v1.2.0` Bilibili `HTTP 567` failure (caused by single-mirror `yt-dlp` selecting overloaded `upos-sz-mirrorcosov` nodes without official `backup_url` failover) with a native built-in Bilibili engine requiring **zero `yt-dlp`**.
  - Ranks official Bilibili `upos`/`cn-` CDN mirrors ahead of flaky `cosov`/`mcdn`/`pcdn` nodes, performs automatic official `backup_url` failover on CDN 5xx/567 errors (strictly aborting on HTTP 401/402/403/451 access denials), downloads video + audio in parallel via multi-connection HTTP Range with SHA-256 checkpoints, and muxes losslessly via FFmpeg into verified MP4/M4A.
  - Supports bare `BV...` IDs (across Extension, `/console`, MCP, CLI, and Android), standard `bilibili.com/video/BV.../?p=N` multi-P videos, `b23.tv` SSRF-safe short links, quality negotiation (`best`, `720`, `480`, `360`, `lowest`), audio-only extraction, and legal WebVTT subtitles.
  - Verified **11/11 diverse real public Bilibili videos** (`docs/compatibility-data/v1.3.0-bilibili-public.json`, 361.7 MB total, zero local fallbacks, zero `yt-dlp`, every file passing FFprobe + real FFmpeg bitstream decode, including the exact 34-minute `BV1xx411c7mD` that failed HTTP 567 in v1.2.0).
- **Android Core Fixes, Native Bilibili & Modern 4-Tab UI (`android/`, `android/tests/AndroidCoreSelfTest.java`, `tools/build_android_apk.py`)**:
  - **DASH Download Fix (`DashEngine.java`)**: Implemented real XXE-hardened Static DASH (`SegmentTemplate`, `SegmentTimeline`, `SegmentList`, `BaseURL`) + Android `MediaExtractor`/`MediaMuxer` MP4/WebM muxing; explicitly rejects DRM and dynamic live MPDs before download and never saves XML/HTML/JSON manifests as `.mp4`.
  - **Strict HTTP 416 / 206 Resume Validator (`HttpRangeValidator.java`)**: Persists `expectedTotal`, `ETag`, and `Last-Modified`; sends `If-Range`; refuses to mark truncated or mismatched 416 `.part` files complete; wipes and cleanly restarts instead.
  - **Streaming HLS, Native Bilibili & Modern UI**: Streaming disk writes (low RAM), per-segment SHA-256 checkpoints, streaming AES-128 decrypt, independent audio track muxing, native `BilibiliResolver.java`, persistent `DownloadQueueStore` (Pause/Resume/Retry/Reboot recovery via `BootReceiver`), Wi-Fi-only toggle, 50 MB storage guard, and redesigned 4-tab rounded-card UI.
  - Added automated 19-assertion JVM regression suite (`AndroidCoreSelfTest.java`) executed automatically on every APK build & GitHub Actions CI.
- **Hardened DSH-12 Recursive OS Audit (`tools/fs-audit-monitor.mjs`, `tests/dsh12-fs-audit.test.mjs`)**:
  - Enabled recursive OS kernel watchers on protected directories (catching short-lived create-then-immediate-delete writes and deep-subdirectory writes), subprocess tracking, and strict completeness enforcement (`SANDBOX_AUDIT_INCOMPLETE` if watcher errors or protected event buffer overflows occur). DSH-12 remains transparently marked pending independent user verification.
- **Fair Multi-Round Monotonic-PTS Competitor Benchmark & Expanded Public Platforms (`tests/benchmark-competitors.mjs`, `tools/public-platform-adapters.mjs`, `tools/platform-registry.mjs`)**:
  - Honestly flagged the v1.2.0 `yt-dlp` repeated-PTS `1.021s` sample as invalid; built a fair 3-round monotonic-PTS 120s HLS benchmark with strict FFprobe duration + A/V track + full decode qualification (`VideoSave 758 ms` vs `FFmpeg 1,817 ms` [2.40×] vs `yt-dlp 2,368 ms` [3.12×], all producing verified `120.021s` decoded files).
  - Added native zero-`yt-dlp` support for **Internet Archive** and **Wikimedia Commons**, an honest evidence-backed `platform-registry.mjs` (`/api/platforms`), `start-unix.sh` SHA-256-verified `yt-dlp` auto-bootstrap on macOS/Linux, adaptive slow-tail & `Retry-After` HTTP-date parsing, and Sigstore provenance vs same-channel `SHA256SUMS.txt` distinction in `tools/updater.mjs`.

## 1.2.0

- **DSH-12 Real OS Filesystem Write Audit & Symlink-Safe Sandbox (`tools/fs-audit-monitor.mjs`, `tools/preferences.mjs`, `tests/dsh12-fs-audit.test.mjs`)**:
  - Added real OS-level filesystem monitoring (`ReadDirectoryChangesW` on Windows, `FSEvents` on macOS, `inotify` on Linux + recursive tree diff) recording actual observed writes and asserting zero out-of-bounds writes across protected user download and state directories.
  - Hardened `assertSandboxPath` with `resolveThroughSymlinks` (rejects symlinks, Windows Junctions, UNC paths, and `os.tmpdir()` escapes for output/settings/profile targets BEFORE any byte is written), pre-persistence SQLite validation, CLI `--out` precedence over `settings.sqlite`, ambient companion URL stripping under `--sandbox`, and `ACTUAL_WRITE_PATHS` reporting across all smoke/compatibility/acceptance runs.
  - Verified all 8 DSH-12 scenarios + junction escape rejection (`tests/dsh12-fs-audit.test.mjs`); DSH-12 remains transparently marked **partially fixed / pending independent user re-verification** in `docs/dsh-feedback-tracker.md`.
- **Browser Launch State Machine & Windows Chrome CI Stability (`tools/edge-session.mjs`, `tests/compatibility-browsers.mjs`, `tests/chrome-stability.mjs`)**:
  - Added structured stages (`BROWSER_NOT_STARTED`, `BROWSER_EXITED_EARLY`, `CDP_NOT_READY`, `EXTENSION_LOAD_FAILED`, `PAGE_LOAD_FAILED`, `PROBE_FAILED`, `DOWNLOAD_FAILED`), captured Chromium stderr diagnostics, verified HTTP `/json/version` readiness before attaching CDP, increased startup deadline to 30s with CI stability flags, and bounded startup-only retries (max 2) without ever retrying functional failures. Verified **6/6 Chrome 158 rounds passed with 0 retries (711 ms median)**.
- **True All-in-One Cross-Platform Installers (`installer/windows/VideoSaveSetup.cs`, `tools/build_setup_exe.py`, `tools/build_offline_windows.py`, `tools/build_deb.py`, `tools/start-unix.sh`, `Launch VideoSave.command`)**:
  - **Windows**: Native graphical WinForms `VideoSave-1.2.0-Setup.exe` (zero admin rights, zero PATH pollution, Start Menu/Desktop/Auto-start options, atomic rollback, silent `/S` verification), complete self-contained Offline Portable ZIP (`VideoSave-1.2.0-win-x64-offline.zip` bundling verified Node.js 24.22.3 + FFmpeg 8.1.2 + yt-dlp 2026.11.23, verified in a network-blackholed zero-dependency environment), and lightweight Portable ZIP.
  - **macOS & Linux**: Self-bootstrapping `tools/start-unix.sh` automatically downloading & SHA-256-verifying official Node.js 24.22.3 on macOS Apple Silicon/Intel and Linux x64/ARM64, double-clickable macOS `.command` launchers, and deterministic Debian/Ubuntu `videosave_1.2.0_all.deb` verified via `dpkg-deb`.
- **Standalone Native Android APK (Beta) & HarmonyOS Guide (`android/`, `tools/build_android_apk.py`, `docs/android-harmonyos.md`)**:
  - Built zero-Root, zero-Termux, zero-Python native Android app (`minSdk 26`, `targetSdk 35`, ARM64/universal ART) with Share Menu intake, 2-byte HLS/HTTP quality probe, Foreground Service progress notification, resumable HTTP Range & HLS (including clear-key AES-128), batch queue, Scoped Storage `Downloads/VideoSave` export, download history, EN/中文 & Dark/Light themes, verified via `apksigner verify` and `aapt2 dump badging`.
  - Clearly distinguishes debug-signed beta builds (`-android-debug.apk`) from release-signed APKs and documents Huawei Mate 60 Pro HarmonyOS 4.x vs HarmonyOS NEXT (ArkTS planned roadmap).
- **Advanced Live Protocols, Platform Short Links, Auto-Updater & `/console` Upgrades (`tools/live-protocols.mjs`, `tools/updater.mjs`, `tools/upgrade-dsh.mjs`, `tools/server.mjs`, `tools/console/`)**:
  - Added LL-HLS (`EXT-X-PART` / `EXT-X-PRELOAD-HINT` / `EXT-X-SERVER-CONTROL`), bounded sliding-window live HLS recording, multi-init discontinuity handling, and Dynamic DASH bounded recording.
  - Added `b23.tv` SSRF-safe short-link resolution, bare `BV...` ID recognition, YouTube Live/Music URL support, verified GitHub Releases auto-updater (`SHA256SUMS.txt` + strict official URL allowlist, never auto-executes), opt-in safe DSH upgrader (`tools/upgrade-dsh.mjs`), live `/console` disk free space, Check Updates, One-Click Component Repair, and sanitized diagnostic bundle export.
  - Enriched `get_version` MCP tool with `installHealth` and optional `checkUpdates` without bloating duplicate tool counts.

## 1.1.0

- **Unified RequestContext, Referrer-Policy & Stage Diagnostics (`tools/request-context.mjs`, `tools/media-source.mjs`)**: Added case-insensitive header merging (`item > perItem > batch > observed`), `Accept` / `Accept-Language` support alongside `Referer` / `Origin` / `User-Agent`, `Referrer-Policy` enforcement (preventing private path/query leakage on auto-observed cross-origin requests while preserving explicit authorized full-URL `Referer`), and granular per-stage diagnostics (`master-playlist`, `variant`, `segment`, `key`, `init`, `mpd`, `mux`, `verification`) with sanitized `sentHeaderNames`.
- **True Quality Availability Probing & Codec/Network Negotiation (`tools/hls-prefetch.mjs`, `tools/dash-manifest.mjs`, `tools/quality-negotiator.mjs`)**: Probes HLS variants via low-traffic 2-byte Range checks (`playlist+range-2b`) to classify `available`, `unavailable` (404/410), `restricted` (401/403/451), and `unknown`; adds `preferCodec` (`av1`/`hevc`/`h264`/`vp9`) and `networkProfile` (`auto`/`high`/`medium`/`low`); automatically falls back past missing 404/410 variants while never bypassing 403/401 access restrictions.
- **Industrial Checkpoint Resume & 2,000-Segment Stress Validation**: Persists structured `checkpoint.json` with recovery telemetry (`completed`, `missing`, `corrupted`, `restored`, `duplicateBytes`, `savedBytes`, `failedSegments`), adds `recover_download`, retries transient CDN HTML error pages on HLS segments before failing cleanly, and verified 2,000-segment 50% interruption resuming 1,000/1,000 segments with zero redundant transfers.
- **Multi-Engine Smart Scheduler, WebM DASH & Adaptive Rate Control (`tools/engine-scheduler.mjs`, `tools/rate-controller.mjs`, `tools/compatibility-policy.mjs`)**: Real executable engine planner with strict non-bypass termination, per-host AIMD concurrency & `429 Retry-After` throttling, WebM (VP9+Opus) static DASH support, CMAF/SRT inspection, and privacy-safe SQLite Compatibility Knowledge Base with 30-day automatic decay.
- **Dedicated Browser Session Serial Lock & Unified Cookie Filtering (`tools/browser-sessions.mjs`, `tools/cookie-store.mjs`)**: Serializes concurrent probes sharing one `browserSessionId` via in-process queue + cross-process lockfile; reports `hasCookies`, `usable`, `diagnosticState`, `lastChallengeAt`; supports in-memory `content` in `import_cookie_file` and consistent `warnings: ["challenge-cookie-ignored"]`.
- **Local Management Center (`/console`) & 6-Client MCP Config Generator (`tools/console/`, `tools/mcp-config-generator.mjs`, `tools/server.mjs`)**: Authenticated loopback-only (`127.0.0.1`) control panel with strict CSP, `X-Frame-Options: DENY`, `HttpOnly; SameSite=Strict` cookie + CSRF checks, live probing, verified quality badges, queue control, runtime health, telemetry, and native config generation for DeepSeek Harness (YAML), Codex (TOML), Claude Code (JSON/CLI), Claude Desktop, Cursor, and Antigravity.
- **Zero-Setup Cross-Platform Packaging & Distribution Kits (`tools/runtime-manager.mjs`, `tools/install-windows.ps1`, `tools/uninstall-windows.ps1`, `tools/start-unix.sh`, `packaging/`)**: User-scoped Windows Setup/Uninstall with atomic rollback (zero PATH pollution, never deletes user videos), macOS/Linux `.tar.gz` release archive & CI verification, upgraded CLI (`--out`, `--headers-json`, `--json-progress`, `--verify`, documented exit codes `0/1/2/3/4/5`), `download_media_batch`, `filenameTemplate`, `conflictAction` (`uniquify|skip|overwrite`), 8+ AI recipes, FAQ, and Winget/Scoop/Homebrew/MCP Registry manifests.

### 简体中文

- **全链路请求头统一、Referrer-Policy 与分阶段诊断**：实现大小写无关的请求头合并（`item > perItem > batch > observed`），新增 `Accept` / `Accept-Language` 支持与 `Referrer-Policy` 策略（自动观察请求跨域自动剥离隐私路径，显式授权 `Referer` 保留完整 URL），并在失败与诊断中精确上报 `master-playlist | variant | segment | key | init | mpd | mux | verification` 阶段、耗时与脱敏 `sentHeaderNames`。
- **真正的画质可用性探测与智能协商**：通过 2 字节 Range 低流量探测将变体准确标记为 `available`、`unavailable`（404/410）、`restricted`（401/403/451）或 `unknown`；新增编码偏好（`av1`/`hevc`/`h264`/`vp9`）与网络档位（`low`/`medium`/`high`）；高画质资源缺失（404）自动回退至已验证可用档，访问控制拒绝（403）严格终止不绕过。
- **工业级 `checkpoint.json` 断点续传与 2,000 分片压测**：持久化恢复统计（`savedBytes`、`corrupted`、`restored`、`failedSegments`），新增 `recover_download` 工具，分片瞬时 HTML 错误页支持有限重试并准确区分非媒体错误与解密失败；实测 2,000 分片 50% 中断恢复零重复下载复用 1,000 片。
- **多引擎智能调度、WebM DASH 与自适应并发控制**：新增可执行多引擎调度器（`engine-scheduler.mjs`）、按主机 AIMD 并发与 429 退避控制器（`rate-controller.mjs`）、WebM（VP9+Opus）静态 DASH、CMAF/SRT 容器校验与隐私安全的 30 天自动衰减网站兼容性知识库。
- **专用隔离浏览器会话串行锁与统一 Cookie 过滤**：同一 `browserSessionId` 并发探测自动串行排队并跨进程加锁，避免互相踢出；状态接口新增 `hasCookies`、`usable`、`diagnosticState` 与 `lastChallengeAt`；`import_cookie_file` 支持内存文本导入并返回统一的 `challenge-cookie-ignored` 告警。
- **独立本机管理中心（`/console`）与 6 大 MCP 客户端配置生成器**：新增仅限 127.0.0.1 配对码认证的现代深浅双色中英文管理中心（严格 CSP、防 CSRF、100% 真实后端接口），支持画质验证、队列控制、组件健康、实时遥测，并一键生成 DeepSeek Harness / Codex / Claude Code / Claude Desktop / Cursor / Antigravity 原生配置。
- **跨平台安装交付与分发套件**：新增 Windows 一键用户态安装/卸载脚本（原子回滚、不污染 PATH、绝不删除用户视频）、macOS/Linux `.tar.gz` 发行包与多系统 CI、增强版 CLI（`--out`、`--headers-json`、`--json-progress`、`--verify` 与 `0/1/2/3/4/5` 退出码）、`download_media_batch`、命名模板与冲突策略、8+ AI 实战手册及 Winget/Scoop/Homebrew/MCP Registry 分发清单。

## 1.0.0

- **Unified Request Context & HLS Header Consistency (`tools/request-context.mjs`)**: Consistent `Referer`, `Origin`, and `User-Agent` propagation across Master Playlist, Media Playlist, init segments, media segments, byte ranges, separate audio and subtitle tracks, authorized AES-128 keys, retries, checkpoint resumes, bounded refreshes, and FFmpeg fallback (including host+port scoped `-cookies`), with strict cross-origin `Cookie` / `Authorization` isolation and accurate HTTP 403 phase reporting.
- **Binary Media Content Identification (`tools/media-inspector.mjs`)**: Content-first container validation for MPEG-TS (including 1-packet, ID3v2-prefixed, M2TS, and verified custom-wrapped TS), fMP4/ISOBMFF, WebVTT subtitles, and AES-128 encrypted segments behind nonstandard URL extensions (`.jpeg`, `.jpg`, `.png`, extensionless) or misleading MIME types. Strictly rejects real images, HTML/JSON/XML error responses, corrupted segments, and DRM containers.
- **SHA-256 Verified Resumable Downloads & Authorized URL Refresh**: Fault-tolerant checkpointing with per-segment/part SHA-256 verification across HLS, static DASH, and HTTP Range transfers. Survives hard process termination (`SIGKILL`), network drops, companion restarts, MCP client disconnects, and signed URL refreshes; detects and selectively re-downloads corrupted parts; supports HLS subtitle staging and 1,000-segment VOD transfers.
- **Expanded `probe_page` & Dedicated Isolated Browser Sessions (`tools/browser-sessions.mjs`, `tools/edge-session.mjs`)**: Added `userAgent`, `browser`, `browserBinary`, `profileMode: "dedicated"`, `browserSessionId`, `networkMode`, `proxy`, and `timeoutBudget` with clean CDP shutdown and status/reset controls (`get_browser_session_status`) while never touching system browser profiles.
- **Smart Quality Negotiation, Batch Queue & DSH MCP Suite**: Added `quality-negotiator.mjs` (`best`, `max`, `auto`, `lowest`, height caps, `exact:HEIGHT`, bitrate/size budgets, SDR/HDR preference), `download_best_media`, `get_version` (with stale-process mismatch detection), `get_capabilities`, `get_engine_capabilities`, `get_effective_settings`, `get_task_report`, `verify_download`, `pause_download`, `resume_download`, single-item `cancel_download({ id, itemIndex })`, `diagnose_probe`, `diagnose_download`, generalized identifier extraction (`idPattern`, `urlTemplate`, `previewOnly`, `deduplicate`), optional Streamlink adapter, unified Netscape/Header `import_cookie_file` + CLI `--cookie-file`, and richer JSONL progress.
- **Complete Test Sandbox Isolation & CI Gate (`tests/test-sandbox.mjs`)**: Dynamic settings/output path resolution and `VIDEOSAVE_TEST_SANDBOX` confinement with automated real-download-directory immutability assertions across all tests and CI.
- **Extension UI Polish & Official Product Website (`site/`)**: Refined visual hierarchy across all 5 themes, companion version mismatch indicators, bilingual DSH integration guides, and an independent GitHub Pages product website powered by live repository JSON reports.

### 简体中文

- **统一请求上下文与 HLS 请求头全链路一致性（`tools/request-context.mjs`）**：在 Master/Media 清单、初始化分片、普通分片、Byte-Range、独立音轨、字幕轨、授权 AES-128 密钥、重试、断点续传、合法刷新及 FFmpeg 回退（修复非默认端口 `-cookies` 域匹配）中一致传递 `Referer`、`Origin`、`User-Agent`，同时严格禁止跨域泄露 `Cookie` 与 `Authorization`，访问被拒时准确报告拒绝阶段。
- **统一二进制媒体内容识别（`tools/media-inspector.mjs`）**：不依赖 URL 后缀（`.jpeg`/`.jpg`/`.png`/无后缀）与 MIME，按字节结构识别 MPEG-TS（含单包、ID3 前缀、M2TS、合法自定义前缀）、fMP4/ISOBMFF、WebVTT 字幕及 AES-128 解密内容；严格拒绝真实图片、HTML/JSON/XML 错误页、损坏分片与 DRM 容器。
- **SHA-256 校验断点续传与合法临时链接刷新**：覆盖 HLS、静态 DASH 与 HTTP Range 的分片级 SHA-256 校验断点续传，通过 25%/50%/90% 强制终止、断网、服务重启、单分片损坏篡改检测、清单变更与千分片压力测试；临时签名过期刷新可复用已完成分片。
- **完善 `probe_page` 与 VideoSave 专用隔离浏览器会话**：新增 `userAgent`、`browser`、`browserBinary`、`profileMode: "dedicated"`、`browserSessionId`、`networkMode`、`proxy`、`timeoutBudget` 与 `get_browser_session_status`，绝不读取系统浏览器隐私数据。
- **智能画质协商、完整串行批量队列与 DSH 专用 MCP 工具集**：新增 `download_best_media`、`get_version`（含旧版进程漂移检测）、`get_capabilities`、`get_engine_capabilities`、`get_effective_settings`、`get_task_report`、`verify_download`、`pause_download`、`resume_download`、单项取消 `cancel_download({ id, itemIndex })`、`diagnose_probe`、`diagnose_download`、通用媒体标识提取与预览确认、统一 Netscape/Header `import_cookie_file` 及增强版 CLI JSONL 进度输出。
- **测试环境彻底沙箱隔离与 CI 强制门禁**：修复静态导入锁死真实 `settings.sqlite` 导致写入用户真实下载目录的问题，所有测试运行于 `.ots/tmp/videosave-tests/` 独立沙箱并执行真实下载目录前后零变更断言。
- **扩展界面精修与独立 GitHub Pages 官网（`site/`）**：优化 5 套主题视觉质感与伴侣版本不一致提醒，新增中英双语 DSH 指南与直接读取真实仓库 JSON 报告的产品官网。

## 1.0.0-rc.2

- Accept single-segment HLS VOD and report whether an access denial came from a playlist, segment or key. Test all three explicit media headers through a master playlist and variant, then verify decoded audio and video from MPEG-TS segments with nonstandard filenames.
- Accept recognized Bilibili and YouTube video page URLs directly in standalone MCP and the CLI. Expose platform download targets in the tool schema and return sanitized CDN status codes when an extractor fails.
- Keep downloads from disposable Chromium profiles and packaged MCP smoke tests in temporary directories. Packaged smoke tests now set their own SQLite path.

### 简体中文

- 支持只有一个分片的 HLS 点播。媒体访问被拒绝时，报告问题发生在清单、分片还是密钥阶段。回归测试核对三种请求头，并校验非标准后缀分片合并后的实际音视频内容。
- 独立 MCP 和命令行可直接接收已识别的 B 站、YouTube 视频页链接。探测工具公开平台下载目标的结构，下载失败时保留脱敏后的 CDN 状态码。
- 临时 Chromium 配置和发行包验收都使用临时下载目录。发行包验收单独创建 SQLite。

## 1.0.0-rc.1

- Allow approved browser playback to supply public HTTPS CDN candidates to managed MCP. Additional origins require exact same-player evidence. Keep observed signed URLs and playback credentials inside the approved session.
- Stage supported clear static DASH before local muxing. Select a video representation and preserve eligible alternate audio and optional external subtitles. Use the native path for local prefetch, with a bounded legacy fallback for selected public manifests.
- Report the failed Chromium startup phase and retry an early connection failure once. Expose Fast, Balanced, Deep, Maximum and Adaptive probe options, retaining the legacy Standard argument and default.
- Show the actual transfer engine and elapsed time in batch progress. Managed MCP adds `get_engine_capabilities` and `get_task_report`. Candidate eligibility reflects the current client's download permission.
- Package the release candidate as portable Windows and developer extension ZIPs. Browser build `0.99.0.1` sorts between the current stable version and `1.0.0`.
- See the [compatibility results](docs/compatibility-report.zh-CN.md), [authorization and format limits](docs/mcp.md), and [security changes](docs/v1-security.md).

### 简体中文

- 托管 MCP 可以使用用户授权的浏览器播放证据下载公网 HTTPS CDN 媒体。关联来源按播放器和具体请求授权，签名地址和会话凭据保留在本机授权流程中。
- 原生静态 DASH 支持选画质、多音轨、独立文本字幕和并行暂存。动态 DASH、跨任务续传和部分复杂多 Period 清单仍待支持。
- 探测增加 Fast、Balanced、Deep、Maximum 和 Adaptive。Chromium 导航前的连接失败可重试一次。托管 MCP 可查询可用引擎，并返回当前任务实际使用的引擎、耗时及校验结果。
- 桌面便携包与三个浏览器开发包附 SHA-256 和 CycloneDX SBOM。浏览器版本为 `0.99.0.1`。安装步骤和已知限制见[安装文档](docs/install.md)与[兼容性实测](docs/compatibility-report.zh-CN.md)。

## 0.10.0

- Add **AI & MCP** settings with individually scoped local clients and credential-free stdio configuration generation.
- Share a user-approved current-tab snapshot and use candidate IDs to queue same-origin media. Grants have a short expiry and can be revoked.
- Add opt-in, temporary browser login sharing for observed same-origin direct media. Managed requests reject redirects and keep cookies out of tool results and persisted settings.
- Accept a site-specific cookie header or Netscape file for a temporary approval. Optionally limit any authorization to one download batch.
- Stage eligible public same-origin HLS, report probe diagnostics, and recheck completed files on disk through managed MCP.
- Recover additional sources from observed public same-origin player JSON in Edge, Chrome, and Firefox.
- Recheck an empty media panel within a bounded window for players attached to open Shadow DOM after loading.
- Apply website settings to managed downloads. Add batch ownership, download limits and an optional activity log with retention and export controls.
- Report site authorization status, candidate eligibility and observed download size without requesting media again.
- Add hour-long and browser-session grants, inherited website download defaults, batch-size limits, minimum known duration and preview filtering.
- Pause and resume queued items, or reapprove failed sources to retry them. Audit records can be filtered by client and outcome.
- Configure direct, environment or unauthenticated HTTP proxy routing for the companion, with a restart pending indicator and connection check.
- Exercise Edge and Chrome login approval, denied access, redirect rejection, dual-track output and same-URL reload revocation through MCP in CI.
- Stage MPEG-TS HLS segments with nonstandard extensions after validating their contents. Resume interrupted transfers from completed parts, track missing indices and optionally retain completed parts.
- Queue serial batches through MCP and HTTP, resolve page links or explicit reference codes when their turn starts, and reuse existing outputs from matching requests.
- Report HLS variants and free-space errors, try the next quality when a variant playlist is missing, and re-probe a public player once after explicit stream expiry.
- Add a local CLI with JSON Lines progress, a single-origin cookie file and a media request User-Agent.
- Add Advanced and Full Access presets, standing approvals for selected site groups, optional private batch history, and explicit reset and revocation controls.
- Update standing browser grants with observed media, preserve IDs for unchanged candidates, and select or download a clear recommendation with managed MCP.
- Require each standing client to opt into unattended downloads. Revoke shared login access when its cookie state changes, including before the first media observation.
- Stage public same-origin AES-128 HLS VOD with validated key length, while preserving managed resource boundaries and DRM diagnostics.
- Replay the observed same-origin playback context for approved managed media and give pending site requests a sanitized access diagnostic.
- Add bounded Maximum Compatibility probing, optional local strategy learning, and rule import, export, and reset controls.
- Recognize FLV sources declared in structured page data and extend compatibility coverage across browser and MCP paths.

## 0.9.0

- Combine visible player evidence, media request MIME, open Shadow DOM, public source metadata and adaptive manifests.
- Refresh the browser panel when players, sources or observed responses change. Group alternate qualities and suppress manifest initialization fragments.
- Recheck an empty panel once for players that attach open Shadow DOM after the initial scan. Group observed DASH fragments with their manifest and distinguish fragment-only playback from a page with no player.
- Give HTTP and MCP consumers candidate evidence, confidence and legal next actions. Recognize DRM and site access restrictions when the observable evidence identifies them.
- Export a diagnostic report through a local allowlist and back up, import or reset browser preferences.
- Produce portable Windows, Chromium, Firefox and experimental Android archives with SHA-256 checksums and a software bill of materials.
- Add cross-browser, packaging and local service security checks. See the [compatibility report](docs/compatibility-report.zh-CN.md) and [HLS benchmarks](docs/hls-benchmark.zh-CN.md) for measurements, source data and failures.

## 0.8.1

Added the Windows portable setup flow, adaptive prefetch, MCP batch waiting and failure details, headers and checkpoint-based recovery.

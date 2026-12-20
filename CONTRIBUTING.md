# Contributing to VideoSave

## First contribution · 第一次参与

**Can a 10-byte response describe a 60-byte video?** Yes. In a partial response, `bytes 10-19/60` covers ten bytes of a sixty-byte file. If the server reports a five-byte body instead, the extension should treat the total as unknown.

**只收到 10 字节，为什么显示 60 字节？** 分片 `bytes 10-19/60` 包含首尾位置，长度为 10，文件总长为 60。如果服务器同时声明分片长为 5，两个字段互相矛盾，扩展应放弃这次大小估计。

From the **source checkout** with Node.js 24, run the focused test below. It uses synthetic headers and needs no browser, FFmpeg, media link or npm install. 在源码根目录运行，只需 Node.js 24。这里使用合成响应头，无需媒体链接、浏览器或额外依赖。

```sh
node --test --test-name-pattern="response size:" tests/media.test.mjs
```

1. Open [response-sizes.json](https://github.com/KaiserIIII/videosave/blob/main/tests/fixtures/response-sizes.json) and copy a case. Use a distinct name and lowercase header names. / 复制一项，改用明确的名称和小写响应头名。
2. Try a single byte at position zero in a one-byte file, then a range beyond the last byte. Set `expected` to the full byte count or `null` if unknown. / 可以试试单字节文件的第一个字节和越过结尾的区间。预期值写文件总字节数，无法判断时填 `null`。
3. Run the same test again. In a pull request against `main`, explain which case was missing and how you got the expected result. A test-only contribution is welcome. / 重跑命令，向 `main` 提交 PR，写明覆盖的边界和计算依据。可以只提交测试。

[Implementation](https://github.com/KaiserIIII/videosave/blob/main/extension/media.mjs) · [HTTP range semantics](https://www.rfc-editor.org/rfc/rfc9110.html#section-14.4) · [Report a discrepancy / 反馈结果差异](https://github.com/KaiserIIII/videosave/issues/new?template=bug_report.md)

Please use invented values. Omit URLs, cookies and captured request headers. 请使用虚构数字，勿提交实际链接、Cookie 或抓包记录。

## Core Engineering Principles
1. **Zero third-party npm dependencies**: All JavaScript uses Node.js 24+ built-ins and standard browser ES modules.
2. **Local-first privacy & strict authorization boundaries**: Never add telemetry, never access system browser profile folders, and never implement DRM or anti-bot bypasses.
3. **Hermetic test isolation**: Every test MUST use `tests/test-sandbox.mjs` (`createTestSandbox`). Never write test artifacts to the user's real `Downloads` or configured `outDir`.
4. **Honest, reproducible evidence**: Every claimed capability or benchmark must be backed by automated tests or JSON reports under `docs/compatibility-data/`.

## Running Tests Locally
```bash
# Syntax check
node --check tools/media-downloads.mjs

# Full automated test suite (isolated inside .ots/tmp/videosave-tests/)
node --test --test-concurrency=2 tests/*.test.mjs

# Build & verify deterministic release archives + CycloneDX SBOM
python tools/build_release.py
python tools/verify_release.py
```

## Pull Request Checklist
- Keep changes focused and well-tested.
- Add regression tests for every bug fix and security hardening change.
- Update EN/zh-CN documentation when changing public CLI, HTTP API, or MCP schemas.
- Never commit personal file paths, cookies, tokens, or private URLs.

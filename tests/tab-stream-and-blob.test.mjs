import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { detectionDiagnostic, diagnosticReport } from '../extension/detection.mjs';
import { sourceTitle } from '../extension/media.mjs';
import { isTabBoundUrlAllowed, sniffMediaContainer } from '../extension/tab-download.mjs';

const project = fileURLToPath(new URL('../', import.meta.url));
const sha256 = buf => createHash('sha256').update(buf).digest('hex');

test('isTabBoundUrlAllowed strictly enforces same-origin for HTTP(S) and blob URLs', () => {
  assert.equal(isTabBoundUrlAllowed('https://web.telegram.org/a/progressive/msg-123:456', 'https://web.telegram.org'), true);
  assert.equal(isTabBoundUrlAllowed('blob:https://web.telegram.org/a1b2c3d4-0000-0000-0000-000000000000', 'https://web.telegram.org'), true);
  assert.equal(isTabBoundUrlAllowed('http://127.0.0.1:8080/a/progressive/v1', 'http://127.0.0.1:8080'), true);
  // Reject cross-origin, credentialed, or non-HTTP(S) URLs
  assert.equal(isTabBoundUrlAllowed('https://evil.example/video.mp4', 'https://web.telegram.org'), false);
  assert.equal(isTabBoundUrlAllowed('blob:https://evil.example/uuid', 'https://web.telegram.org'), false);
  assert.equal(isTabBoundUrlAllowed('https://user:pass@web.telegram.org/a/progressive/v1', 'https://web.telegram.org'), false);
  assert.equal(isTabBoundUrlAllowed('file:///C:/Windows/win.ini', 'https://web.telegram.org'), false);
  assert.equal(isTabBoundUrlAllowed('javascript:alert(1)', 'https://web.telegram.org'), false);
  assert.equal(isTabBoundUrlAllowed('https://web.telegram.org/a/progressive/v1', ''), false);
});

test('sniffMediaContainer validates real media headers and rejects HTML/XML/JSON payloads', () => {
  const mp4 = Uint8Array.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
  const mov = Uint8Array.from([0x00, 0x00, 0x00, 0x14, 0x66, 0x74, 0x79, 0x70, 0x71, 0x74, 0x20, 0x20]);
  const webm = Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x00, 0x00, 0x00]);
  const ogg = Uint8Array.from([0x4f, 0x67, 0x67, 0x53, 0x00, 0x02]);
  const html = new TextEncoder().encode('<!DOCTYPE html><html><body>404 Not Found</body></html>');
  const mpd = new TextEncoder().encode('<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011"></MPD>');
  const json = new TextEncoder().encode('{"error":"unauthorized"}');

  assert.equal(sniffMediaContainer(mp4, 'video/mp4'), 'mp4');
  assert.equal(sniffMediaContainer(mp4, 'application/octet-stream'), 'mp4');
  assert.equal(sniffMediaContainer(mov, 'video/quicktime'), 'mov');
  assert.equal(sniffMediaContainer(webm, 'video/webm'), 'webm');
  assert.equal(sniffMediaContainer(webm, 'video/x-matroska'), 'mkv');
  assert.equal(sniffMediaContainer(ogg, 'video/ogg'), 'ogv');
  // Must NEVER accept HTML, XML/MPD, or JSON even when Content-Type lies
  assert.equal(sniffMediaContainer(html, 'video/mp4'), null);
  assert.equal(sniffMediaContainer(mpd, 'video/mp4'), null);
  assert.equal(sniffMediaContainer(json, 'video/mp4'), null);
  assert.equal(sniffMediaContainer(new Uint8Array(2), 'video/mp4'), null);
});

test('sourceTitle extracts Telegram Web K stream JSON fileName and skips synthetic Web A IDs and raw blob UUIDs', () => {
  const tgK = 'https://web.telegram.org/k/stream/' + encodeURIComponent(JSON.stringify({
    dcId: 5,
    fileName: 'Mountain_Sunset_4K.mp4',
    size: 123456,
    mimeType: 'video/mp4',
  }));
  assert.equal(sourceTitle({ url: tgK }), 'Mountain Sunset 4K');
  assert.equal(sourceTitle({ url: 'https://web.telegram.org/a/progressive/msg-1003624740805-12345:987654321' }), '');
  assert.equal(sourceTitle({ url: 'blob:https://web.telegram.org/4a7c8b21-1234-4567-89ab-cdef01234567' }), '');
  assert.equal(sourceTitle({ url: 'blob:https://web.telegram.org/4a7c8b21-1234-4567-89ab-cdef01234567', filename: 'Clip_01.mp4' }), 'Clip_01');
});

test('detectionDiagnostic and diagnosticReport cleanly represent restricted-content without leaking raw data', () => {
  const diag = detectionDiagnostic({ blockers: ['restricted-content'], players: 1 });
  assert.equal(diag.code, 'restricted-content');
  assert.equal(diag.nextAction, 'review-page');
  assert.deepEqual(diag.blockers, ['restricted-content']);
  const exported = diagnosticReport({ diagnostic: diag, streams: [] });
  assert.equal(exported.diagnostic.code, 'restricted-content');
  assert.deepEqual(exported.diagnostic.blockers, ['restricted-content']);
});

const runBrowserE2E = process.platform === 'win32';

test('Edge E2E: tab-context SW clamped-206 progressive stream, direct blob video, protected-content refusal, and HTML rejection', {
  skip: !runBrowserE2E && 'Real Edge E2E runs on Windows delivery CI',
}, async t => {
  const { connectCdp, withEdge } = await import('../tools/edge-session.mjs');
  const { createTestSandbox } = await import('./test-sandbox.mjs');

  const sandbox = await createTestSandbox('tab-stream-blob');
  const restoreEnv = sandbox.applyProcessEnv();
  const directory = sandbox.downloads;
  t.after(async () => { restoreEnv(); await sandbox.cleanup(); });

  // Generate a real ~1.4 MB MP4 (spans multiple 512 KiB clamped 206 chunks like Telegram Web A SW)
  const samplePath = path.join(directory, 'source-sample.mp4');
  execFileSync(process.env.FFMPEG_BIN || 'ffmpeg', [
    '-v', 'error',
    '-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=24',
    '-f', 'lavfi', '-i', 'sine=frequency=660',
    '-t', '6',
    '-c:v', 'libx264', '-b:v', '1800k', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '128k',
    '-movflags', '+faststart',
    samplePath,
  ], { cwd: directory, windowsHide: true });
  const sampleBytes = await readFile(samplePath);
  const sampleHash = sha256(sampleBytes);
  assert.ok(sampleBytes.length > 700 * 1024, `expected multi-chunk MP4 (>700 KiB), got ${sampleBytes.length}`);

  let virtualServerHits = 0;

  // Service worker script that synthesizes /a/progressive/* with 512 KiB clamped 206 responses (Telegram Web A behavior)
  // AND serves a disguised HTML 206 at /a/progressive/fake-html to prove magic-byte rejection.
  const swCode = `
    let cachedMedia = null;
    async function loadMedia() {
      if (cachedMedia) return cachedMedia;
      const r = await fetch('/__seed/source.bin');
      cachedMedia = new Uint8Array(await r.arrayBuffer());
      return cachedMedia;
    }
    self.addEventListener('install', e => {
      e.waitUntil(loadMedia().then(() => self.skipWaiting()));
    });
    self.addEventListener('activate', e => {
      e.waitUntil(self.clients.claim());
    });
    self.addEventListener('fetch', e => {
      const url = new URL(e.request.url);
      if (url.pathname === '/a/progressive/fake-html') {
        const html = new TextEncoder().encode('<!DOCTYPE html><html><body>Expired Error Page</body></html>');
        e.respondWith(new Response(html, {
          status: 206,
          headers: {
            'Content-Type': 'video/mp4',
            'Content-Range': 'bytes 0-' + (html.byteLength - 1) + '/' + html.byteLength,
            'Content-Length': String(html.byteLength),
          },
        }));
        return;
      }
      if (url.pathname === '/a/progressive/non-ranged-200') {
        e.respondWith((async () => {
          const data = await loadMedia();
          return new Response(data, {
            status: 200,
            headers: {
              'Content-Type': 'video/mp4',
              'Content-Length': String(data.byteLength),
              'Content-Disposition': 'attachment; filename="full-sw-200.mp4"',
            },
          });
        })());
        return;
      }
      if (url.pathname.startsWith('/a/progressive/msg-')) {
        e.respondWith((async () => {
          const data = await loadMedia();
          const total = data.byteLength;
          const range = e.request.headers.get('Range') || 'bytes=0-';
          const m = /^bytes=(\\d+)-(\\d*)$/.exec(range);
          const start = m ? Number(m[1]) : 0;
          const reqEnd = m && m[2] !== '' ? Math.min(total - 1, Number(m[2])) : total - 1;
          // Emulate Telegram Web A MTProto 512 KiB clamped 206 chunks!
          const CLAMP = 512 * 1024;
          const end = Math.min(reqEnd, start + CLAMP - 1, total - 1);
          const slice = data.subarray(start, end + 1);
          return new Response(slice, {
            status: 206,
            headers: {
              'Content-Type': 'video/mp4',
              'Content-Range': 'bytes ' + start + '-' + end + '/' + total,
              'Content-Length': String(slice.byteLength),
              'Content-Disposition': 'attachment; filename="authorized-sw-clip.mp4"',
              'Accept-Ranges': 'bytes',
            },
          });
        })());
      }
    });
  `;

  const swPageHtml = `<!doctype html><html><head><title>Authorized Chat</title></head><body>
    <main>
      <div id="MediaViewer" class="MediaViewer">
        <div class="MediaViewerActions"><button class="icon-download" aria-label="Download">Download</button></div>
        <video id="v" controls muted playsinline></video>
        <p class="media-viewer-caption">Authorized SW Progressive Video</p>
      </div>
    </main>
    <script>
      (async () => {
        const reg = await navigator.serviceWorker.register('/a/sw.js', { scope: '/a/' });
        await navigator.serviceWorker.ready;
        if (!navigator.serviceWorker.controller) {
          location.reload();
          return;
        }
        const v = document.getElementById('v');
        v.src = '/a/progressive/msg-1003624740805-42:999';
        v.load();
        await v.play().catch(() => {});
        window.__swReady = true;
      })();
    </script>
  </body></html>`;

  const blobPageHtml = `<!doctype html><html><head><title>Direct Blob Clip</title></head><body>
    <main>
      <h1>Authorized Blob Clip</h1>
      <video id="bv" controls muted playsinline></video>
    </main>
    <script>
      (async () => {
        const r = await fetch('/__seed/source.bin');
        const buf = await r.arrayBuffer();
        const blobUrl = URL.createObjectURL(new Blob([buf], { type: 'video/mp4' }));
        const v = document.getElementById('bv');
        v.src = blobUrl;
        v.load();
        await v.play().catch(() => {});
        window.__blobUrl = blobUrl;
        window.__blobReady = true;
      })();
    </script>
  </body></html>`;

  const protectedPageHtml = `<!doctype html><html><head><title>Protected VIP Channel</title></head><body class="no-forwards">
    <main>
      <div class="Message is-protected" data-protected="true">
        <video id="pv" controls muted playsinline></video>
      </div>
    </main>
    <script>
      (async () => {
        const r = await fetch('/__seed/source.bin');
        const buf = await r.arrayBuffer();
        const blobUrl = URL.createObjectURL(new Blob([buf], { type: 'video/mp4' }));
        const v = document.getElementById('pv');
        v.src = blobUrl;
        v.load();
        window.__protectedBlobUrl = blobUrl;
        window.__protectedReady = true;
      })();
    </script>
  </body></html>`;

  const server = createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    res.setHeader('cache-control', 'no-store');
    if (u.pathname === '/__seed/source.bin') {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': sampleBytes.length });
      return res.end(sampleBytes);
    }
    if (u.pathname === '/a/sw.js') {
      res.writeHead(200, { 'content-type': 'application/javascript', 'service-worker-allowed': '/a/' });
      return res.end(swCode);
    }
    if (u.pathname === '/a/' || u.pathname === '/a/index.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(swPageHtml);
    }
    if (u.pathname === '/blob') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(blobPageHtml);
    }
    if (u.pathname === '/protected') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(protectedPageHtml);
    }
    if (u.pathname.startsWith('/a/progressive/')) {
      virtualServerHits++;
      res.writeHead(404, { 'content-type': 'text/html' });
      return res.end('<h1>404 Virtual Service Worker URL Not On Server</h1>');
    }
    res.writeHead(404).end();
  });

  const signal = AbortSignal.timeout(90_000);
  async function until(get) {
    while (!signal.aborted) {
      const result = await get();
      if (result) return result;
      await sleep(150, undefined, { signal });
    }
    signal.throwIfAborted();
  }

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;

  try {
    await withEdge([
      '--disable-features=DisableLoadExtensionCommandLineSwitch',
      '--autoplay-policy=no-user-gesture-required',
      '--load-extension=' + path.join(project, 'extension'),
    ], async ({ list, browserUrl }) => {
      const findWorker = async () => (await list()).find(row => row.type === 'service_worker' && row.url.endsWith('/background.mjs'));
      const worker = await until(findWorker);
      const tabTarget = (await list()).find(row => row.url === 'about:blank');
      const page = await connectCdp(tabTarget.webSocketDebuggerUrl, signal);
      const service = await connectCdp(worker.webSocketDebuggerUrl, signal);
      const cdp = await connectCdp(browserUrl, signal);
      let popup;
      try {
        await until(() => service.evaluate('Boolean(globalThis.chrome?.storage?.local && globalThis.chrome?.downloads)').catch(() => false));
        // Deliberately configure a paired (unreachable) companion to PROVE tabBound streams bypass companion!
        await service.evaluate(`chrome.storage.local.set({connection:{endpoint:'http://127.0.0.1:1',token:'paired-fake'}})`);

        const popupUrl = new URL('/popup.html', worker.url).href;
        const { targetId } = await cdp.send('Target.createTarget', { url: popupUrl, background: true });
        const popupTarget = await until(async () => (await list()).find(row => row.id === targetId));
        popup = await connectCdp(popupTarget.webSocketDebuggerUrl, signal);

        // === Test 1: Service Worker Clamped-206 Virtual Stream (/a/progressive/msg-...) ===
        await page.send('Page.navigate', { url: origin + '/a/' });
        await page.send('Page.bringToFront');
        await until(() => page.evaluate('Boolean(window.__swReady && navigator.serviceWorker?.controller && document.querySelector("#v")?.readyState >= 1)').catch(() => false));

        await page.send('Page.bringToFront');
        await popup.send('Page.reload');
        await until(() => popup.evaluate('document.querySelectorAll("#media li").length === 1').catch(() => false));
        const swRowUrl = await popup.evaluate('document.querySelector("#media li")?.dataset.url');
        assert.equal(swRowUrl, origin + '/a/progressive/msg-1003624740805-42:999');

        await popup.evaluate('document.querySelector("#media li .download-button").click()');
        const swJob = await until(async () => {
          const jobs = await service.evaluate('chrome.storage.local.get("downloadJobs").then(s => s.downloadJobs ?? [])');
          const job = jobs[0];
          if (job?.state === 'failed') assert.fail('SW tab download failed: ' + job.note);
          return job?.state === 'done' && job;
        });
        const [swFile] = await service.evaluate(`chrome.downloads.search({id:${swJob.files[0].id}})`);
        assert.ok(swFile?.filename, 'SW download file should exist');
        const swSavedBytes = await readFile(swFile.filename);
        assert.equal(sha256(swSavedBytes), sampleHash, 'SW clamped-206 download must match source SHA-256 byte-for-byte');
        assert.equal(virtualServerHits, 0, 'Virtual SW URL must never hit HTTP server directly');
        const probeOut = JSON.parse(execFileSync(process.env.FFPROBE_BIN || 'ffprobe', [
          '-v', 'error', '-of', 'json', '-show_entries', 'format=duration:stream=codec_type,width,height', swFile.filename,
        ], { encoding: 'utf8', windowsHide: true }));
        assert.ok(probeOut.streams.some(s => s.codec_type === 'video' && s.width === 640 && s.height === 360));
        assert.ok(probeOut.streams.some(s => s.codec_type === 'audio'));
        assert.deepEqual(await service.evaluate(`(async () => {
          const root = await navigator.storage.getDirectory();
          const dir = await root.getDirectoryHandle('tab-downloads');
          return Array.fromAsync(dir.keys());
        })()`), [], 'tab-downloads OPFS directory must be completely clean after completion');

        // === Test 2: Direct Non-MSE blob: <video> Capture ===
        await page.send('Page.navigate', { url: origin + '/blob' });
        await page.send('Page.bringToFront');
        await until(() => page.evaluate('Boolean(window.__blobReady && document.querySelector("#bv")?.readyState >= 1)').catch(() => false));
        const expectedBlobUrl = await page.evaluate('window.__blobUrl');

        await page.send('Page.bringToFront');
        await popup.send('Page.reload');
        await until(() => popup.evaluate('document.querySelectorAll("#media li").length === 1').catch(() => false));
        const blobRowUrl = await popup.evaluate('document.querySelector("#media li")?.dataset.url');
        assert.equal(blobRowUrl, expectedBlobUrl);

        await popup.evaluate('document.querySelector("#media li .download-button").click()');
        const blobJob = await until(async () => {
          const jobs = await service.evaluate('chrome.storage.local.get("downloadJobs").then(s => s.downloadJobs ?? [])');
          const job = jobs.find(entry => entry.stream?.url === expectedBlobUrl);
          if (job?.state === 'failed') assert.fail('Blob tab download failed: ' + job.note);
          return job?.state === 'done' && job;
        });
        const [blobFile] = await service.evaluate(`chrome.downloads.search({id:${blobJob.files[0].id}})`);
        const blobSavedBytes = await readFile(blobFile.filename);
        assert.equal(sha256(blobSavedBytes), sampleHash, 'Direct blob download must match source SHA-256 byte-for-byte');
        assert.deepEqual(await service.evaluate(`(async () => {
          const root = await navigator.storage.getDirectory();
          const dir = await root.getDirectoryHandle('tab-downloads');
          return Array.fromAsync(dir.keys());
        })()`), []);

        // === Test 3: Protected Content (`Restrict Saving Content` / `no-forwards` / `is-protected`) Refusal ===
        await page.send('Page.navigate', { url: origin + '/protected' });
        await page.send('Page.bringToFront');
        await until(() => page.evaluate('Boolean(window.__protectedReady)').catch(() => false));
        const protectedBlobUrl = await page.evaluate('window.__protectedBlobUrl');

        await page.send('Page.bringToFront');
        await popup.send('Page.reload');
        await until(() => popup.evaluate('document.readyState === "complete" && /禁止保存内容|restricts saving content/i.test(document.querySelector("#hint")?.textContent || "")').catch(() => false));
        assert.equal(await popup.evaluate('document.querySelectorAll("#media li").length'), 0, 'Protected video must NEVER appear in candidate list');

        // Even if someone manually attempts to enqueue the protected blob URL directly, runtime guard MUST refuse it!
        const [activeTabId] = await service.evaluate('chrome.tabs.query({active:true,currentWindow:true}).then(ts => [ts[0].id])');
        const directProtected = await popup.evaluate(`chrome.runtime.sendMessage({
          scope:'media-downloads', action:'enqueue', streams:[{
            url:${JSON.stringify(protectedBlobUrl)}, kind:'mp4', title:'BypassAttempt',
            tabBound:true, tabId:${activeTabId}, frameId:0, tabOrigin:${JSON.stringify(origin)}, blobVerified:true
          }]
        })`);
        assert.ifError(directProtected.error);
        const refusedJob = await until(async () => {
          const jobs = await service.evaluate('chrome.storage.local.get("downloadJobs").then(s => s.downloadJobs ?? [])');
          const job = jobs.find(entry => entry.title === 'BypassAttempt');
          return job && ['failed', 'done'].includes(job.state) && job;
        });
        assert.equal(refusedJob.state, 'failed', 'Runtime protection guard MUST fail protected content capture');
        assert.match(refusedJob.note, /禁止保存内容/);
        assert.equal((await service.evaluate('chrome.downloads.search({})')).length, 2, 'Zero new downloads allowed for protected content');

        // === Test 4: Disguised HTML 206 Rejection & Cross-Origin Rejection ===
        await page.send('Page.navigate', { url: origin + '/a/' });
        await page.send('Page.bringToFront');
        await until(() => page.evaluate('Boolean(window.__swReady && navigator.serviceWorker?.controller)').catch(() => false));

        const crossOriginRes = await popup.evaluate(`chrome.runtime.sendMessage({
          scope:'media-downloads', action:'enqueue', streams:[{
            url:'blob:https://evil.example/uuid', kind:'mp4', title:'CrossOrigin',
            tabBound:true, tabId:${activeTabId}, frameId:0, tabOrigin:${JSON.stringify(origin)}
          }]
        })`);
        assert.ok(crossOriginRes.error, 'Cross-origin tabBound blob URL must be rejected on enqueue');

        const fakeHtmlRes = await popup.evaluate(`chrome.runtime.sendMessage({
          scope:'media-downloads', action:'enqueue', streams:[{
            url:${JSON.stringify(origin + '/a/progressive/fake-html')}, kind:'mp4', title:'FakeHtml206',
            tabBound:true, tabId:${activeTabId}, frameId:0, tabOrigin:${JSON.stringify(origin)}
          }]
        })`);
        assert.ifError(fakeHtmlRes.error);
        const fakeJob = await until(async () => {
          const jobs = await service.evaluate('chrome.storage.local.get("downloadJobs").then(s => s.downloadJobs ?? [])');
          const job = jobs.find(entry => entry.title === 'FakeHtml206');
          return job && ['failed', 'done'].includes(job.state) && job;
        });
        assert.equal(fakeJob.state, 'failed', 'Disguised HTML 206 response must be rejected');
        assert.match(fakeJob.note, /不是有效媒体文件/);
        assert.equal((await service.evaluate('chrome.downloads.search({})')).length, 2, 'HTML error page must NEVER be saved as MP4');

        // === Test 5: Non-ranged 200 OK Service Worker stream fallback ===
        const fullSwRes = await popup.evaluate(`chrome.runtime.sendMessage({
          scope:'media-downloads', action:'enqueue', streams:[{
            url:${JSON.stringify(origin + '/a/progressive/non-ranged-200')}, kind:'mp4', title:'NonRangedSW',
            tabBound:true, tabId:${activeTabId}, frameId:0, tabOrigin:${JSON.stringify(origin)}
          }]
        })`);
        assert.ifError(fullSwRes.error);
        const fullSwJob = await until(async () => {
          const jobs = await service.evaluate('chrome.storage.local.get("downloadJobs").then(s => s.downloadJobs ?? [])');
          const job = jobs.find(entry => entry.title === 'NonRangedSW');
          if (job?.state === 'failed') assert.fail('Non-ranged 200 SW download failed: ' + job.note);
          return job?.state === 'done' && job;
        });
        const [fullSwFile] = await service.evaluate(`chrome.downloads.search({id:${fullSwJob.files[0].id}})`);
        assert.equal(sha256(await readFile(fullSwFile.filename)), sampleHash, 'Non-ranged 200 SW stream must match source SHA-256');
        assert.equal(virtualServerHits, 0, 'Non-ranged SW URL must never hit HTTP server directly');
        assert.deepEqual(await service.evaluate(`(async () => {
          const root = await navigator.storage.getDirectory();
          const dir = await root.getDirectoryHandle('tab-downloads');
          return Array.fromAsync(dir.keys());
        })()`), [], 'OPFS must stay clean after all tab downloads');
      } finally {
        popup?.close();
        page.close();
        service.close();
        cdp.close();
      }
    }, signal, { downloadsDirectory: directory });
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

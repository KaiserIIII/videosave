import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const project = fileURLToPath(new URL('../', import.meta.url));
const sha256 = buf => createHash('sha256').update(buf).digest('hex');
const runBrowserE2E = process.platform === 'win32';

const VIDEO_IDS = ['document5023839614251569766', 'document6179313300094853621'];
const VIDEO_PATHS = VIDEO_IDS.map(id => '/a/progressive/' + id);

test('Telegram Web "Restrict Saving Content" protected messages download 2 videos from the signed-in tab', {
  skip: !runBrowserE2E && 'Real Edge E2E runs on Windows delivery CI',
}, async t => {
  const { connectCdp, withEdge } = await import('../tools/edge-session.mjs');

  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'videosave-telegram-fixture-'));
  t.after(() => rm(tempDir, { recursive: true, force: true }));

  // Write the cert-generation script separately so PowerShell receives literal script text.
  const ps1Path = path.join(tempDir, 'make-cert.ps1');
  const pfxPath = path.join(tempDir, 'telegram-fixture.pfx');
  await writeFile(ps1Path, [
    "param([string]$PfxPath, [string]$Pass)",
    "$cert = New-SelfSignedCertificate -DnsName 'web.telegram.org' -CertStoreLocation 'Cert:\\CurrentUser\\My' -NotAfter (Get-Date).AddDays(2) -KeyExportPolicy Exportable -KeyAlgorithm RSA -KeyLength 2048 -FriendlyName 'VideoSave Telegram E2E Fixture'",
    "$pwd = ConvertTo-SecureString -String $Pass -Force -AsPlainText",
    "Export-PfxCertificate -Cert $cert -FilePath $PfxPath -Password $pwd | Out-Null",
    "Remove-Item \"Cert:\\CurrentUser\\My\\$($cert.Thumbprint)\"",
  ].join('\n'));
  execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1Path, pfxPath, 'videosave-test'], {
    encoding: 'utf8', windowsHide: true,
  });

  // A real multi-chunk MP4 so each of the two fixture videos exercises Telegram's 512 KiB clamped 206 streaming.
  const samplePath = path.join(tempDir, 'sample.mp4');
  execFileSync(process.env.FFMPEG_BIN || 'ffmpeg', [
    '-v', 'error',
    '-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=24',
    '-f', 'lavfi', '-i', 'sine=frequency=520',
    '-t', '6',
    '-c:v', 'libx264', '-b:v', '1800k', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '128k',
    '-movflags', '+faststart',
    samplePath,
  ], { cwd: tempDir, windowsHide: true });
  const sampleBytes = await readFile(samplePath);
  const sampleHash = sha256(sampleBytes);
  assert.ok(sampleBytes.length > 700 * 1024, `expected multi-chunk MP4 (>700 KiB), got ${sampleBytes.length}`);

  let directProgressiveHits = 0;

  // Real page Service Worker: serves both protected Telegram-style progressive URLs with clamped 206 parts.
  const swCode = `
    let cachedMedia = null;
    async function loadMedia() {
      if (cachedMedia) return cachedMedia;
      const response = await fetch('/__seed/source.bin');
      cachedMedia = new Uint8Array(await response.arrayBuffer());
      return cachedMedia;
    }
    self.addEventListener('install', event => {
      event.waitUntil(loadMedia().then(() => self.skipWaiting()));
    });
    self.addEventListener('activate', event => {
      event.waitUntil(self.clients.claim());
    });
    self.addEventListener('fetch', event => {
      const url = new URL(event.request.url);
      if (!url.pathname.startsWith('/a/progressive/document')) return;
      event.respondWith((async () => {
        const data = await loadMedia();
        const total = data.byteLength;
        const range = event.request.headers.get('Range') || 'bytes=0-';
        const match = /^bytes=(\\d+)-(\\d*)$/.exec(range);
        const start = match ? Number(match[1]) : 0;
        const requestedEnd = match && match[2] !== '' ? Math.min(total - 1, Number(match[2])) : total - 1;
        // Telegram Web A clamps every Range response to one 512 KiB MTProto part.
        const end = Math.min(requestedEnd, start + 512 * 1024 - 1, total - 1);
        const slice = data.subarray(start, end + 1);
        return new Response(slice, {
          status: 206,
          headers: {
            'Content-Type': 'video/mp4',
            'Content-Range': 'bytes ' + start + '-' + end + '/' + total,
            'Content-Length': String(slice.byteLength),
            'Accept-Ranges': 'bytes',
          },
        });
      })());
    });
  `;

  const pageHtml = `<!doctype html><html><head><meta charset="utf-8"><title>Telegram Protected Streams</title></head><body>
    <div class="MessageList messages-container">
      <div id="message-945" class="Message message-list-item is-protected last-in-group">
        <div class="message-content media"><video class="full-media" muted playsinline preload="auto"></video></div>
      </div>
      <div id="message-946" class="Message message-list-item is-protected last-in-group">
        <div class="message-content media"><video class="full-media" muted playsinline preload="auto"></video></div>
      </div>
    </div>
    <script>
      (async () => {
        const paths = ${JSON.stringify(VIDEO_PATHS)};
        await navigator.serviceWorker.register('/a/sw.js', { scope: '/a/' });
        await navigator.serviceWorker.ready;
        if (!navigator.serviceWorker.controller) {
          location.reload();
          return;
        }
        const videos = [...document.querySelectorAll('video')];
        videos.forEach((video, index) => { video.src = paths[index]; video.load(); });
        await new Promise(resolve => {
          let pending = videos.length;
          const done = () => { if (--pending === 0) resolve(); };
          videos.forEach(video => {
            if (video.readyState >= 1) done();
            else { video.addEventListener('loadedmetadata', done, { once: true }); video.addEventListener('error', done, { once: true }); }
          });
          setTimeout(resolve, 6000);
        });
        window.__telegramFixtureReady = true;
      })();
    </script>
  </body></html>`;

  const pfx = await readFile(pfxPath);
  const server = createServer({ pfx, passphrase: 'videosave-test' }, (req, res) => {
    const u = new URL(req.url, 'https://web.telegram.org');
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
      return res.end(pageHtml);
    }
    if (u.pathname.startsWith('/a/progressive/')) directProgressiveHits++;
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;
  const origin = `https://web.telegram.org:${port}`;
  const videoUrls = VIDEO_PATHS.map(videoPath => origin + videoPath);

  const signal = AbortSignal.timeout(120_000);
  async function until(get) {
    while (!signal.aborted) {
      const result = await get();
      if (result) return result;
      await sleep(150, undefined, { signal });
    }
    signal.throwIfAborted();
  }

  await withEdge([
    '--disable-features=DisableLoadExtensionCommandLineSwitch',
    '--autoplay-policy=no-user-gesture-required',
    '--host-resolver-rules=MAP web.telegram.org 127.0.0.1',
    '--ignore-certificate-errors',
    '--load-extension=' + path.join(project, 'extension'),
  ], async ({ list, browserUrl }) => {
    const findWorker = async () => (await list()).find(row => row.type === 'service_worker' && row.url.endsWith('/background.mjs'));
    const worker = await until(findWorker);
    const tabTarget = (await list()).find(row => row.url === 'about:blank');
    const page = await connectCdp(tabTarget.webSocketDebuggerUrl, signal);
    const service = await connectCdp(worker.webSocketDebuggerUrl, signal);
    const cdp = await connectCdp(browserUrl, signal);
    const popupUrl = new URL('/popup.html', worker.url).href;
    let popup;
    try {
      await until(() => service.evaluate('Boolean(globalThis.chrome?.storage?.local && globalThis.chrome?.downloads)').catch(() => false));

      // Reserve the top-level path as a real HTTPS origin whose hostname is web.telegram.org.
      await page.send('Page.navigate', { url: origin + '/a/' });
      await page.send('Page.bringToFront');
      await until(() => page.evaluate("location.hostname === 'web.telegram.org' && Boolean(window.__telegramFixtureReady) && document.querySelectorAll('video').length === 2 && Boolean(navigator.serviceWorker?.controller)").catch(() => false));
      const fixtureState = await page.evaluate("({ host: location.hostname, protectedMessages: document.querySelectorAll('.Message.is-protected').length, videos: document.querySelectorAll('video').length, controller: Boolean(navigator.serviceWorker?.controller) })");
      assert.equal(fixtureState.host, 'web.telegram.org');
      assert.equal(fixtureState.protectedMessages, 2);
      assert.equal(fixtureState.controller, true);

      const { targetId } = await cdp.send('Target.createTarget', { url: popupUrl, background: true });
      const popupTarget = await until(async () => (await list()).find(row => row.id === targetId));
      popup = await connectCdp(popupTarget.webSocketDebuggerUrl, signal);
      await page.send('Page.bringToFront');
      await popup.send('Page.reload');

      // v1.3.4 returned `restricted-content` and zero rows for these .Message.is-protected videos.
      await until(() => popup.evaluate('document.readyState === "complete" && document.querySelectorAll("#media li").length === 2').catch(() => false));
      const hint = await popup.evaluate('document.querySelector("#hint")?.textContent || ""');
      assert.doesNotMatch(hint, /禁止保存内容|restricts saving content/i, 'Telegram protected messages must not be blocked as restricted-content');
      const rows = await popup.evaluate('[...document.querySelectorAll("#media li")].map(li => li.dataset.url)');
      assert.deepEqual(rows.slice().sort(), videoUrls.slice().sort(), 'both protected Telegram videos must appear as candidates');

      // Download both, one after the other, through the real popup buttons ->
      // media-downloads -> tab-download -> chrome.downloads.
      for (const videoUrl of videoUrls) {
        const clicked = await popup.evaluate(`(() => { const row = [...document.querySelectorAll('#media li')].find(li => li.dataset.url === ${JSON.stringify(videoUrl)}); const button = row?.querySelector('.download-button'); if (!button) return false; button.click(); return true; })()`);
        assert.equal(clicked, true, `download button missing for ${videoUrl}`);
        await until(async () => {
          const jobsNow = await service.evaluate('chrome.storage.local.get("downloadJobs").then(s => s.downloadJobs ?? [])');
          const job = jobsNow.find(entry => entry.stream?.url === videoUrl);
          if (job && ['failed', 'cancelled'].includes(job.state)) assert.fail(`Telegram protected download failed: ${job.note}`);
          return job?.state === 'done';
        });
      }

      const jobs = await service.evaluate('chrome.storage.local.get("downloadJobs").then(s => s.downloadJobs ?? [])');
      const matching = jobs.filter(job => videoUrls.includes(job.stream?.url));
      assert.equal(matching.length, 2, 'exactly two Telegram-video jobs expected');
      for (const videoUrl of videoUrls) {
        const job = matching.find(entry => entry.stream.url === videoUrl);
        assert.ok(job?.stream?.tabBound, 'job must stay bound to the Telegram tab');
        assert.equal(job.stream.tabOrigin, origin);
        const [file] = await service.evaluate(`chrome.downloads.search({id:${job.files[0].id}})`);
        assert.ok(file?.filename, 'saved file missing');
        const saved = await readFile(file.filename);
        assert.equal(sha256(saved), sampleHash, 'saved video must match source byte-for-byte');
        const probed = JSON.parse(execFileSync(process.env.FFPROBE_BIN || 'ffprobe', [
          '-v', 'error', '-of', 'json', '-show_entries', 'format=duration:stream=codec_type,width,height', file.filename,
        ], { encoding: 'utf8', windowsHide: true }));
        assert.ok(probed.streams.some(stream => stream.codec_type === 'video' && stream.width === 640 && stream.height === 360));
        assert.ok(probed.streams.some(stream => stream.codec_type === 'audio'));
      }
      assert.equal(directProgressiveHits, 0, 'SW virtual Telegram stream must never hit the HTTP server directly');
      // OPFS checkpoints for both completed tab-bound jobs must be fully cleaned up.
      const leftovers = await service.evaluate(`(async () => { const root = await navigator.storage.getDirectory(); const dir = await root.getDirectoryHandle('tab-downloads'); return Array.fromAsync(dir.keys()); })()`);
      assert.deepEqual(leftovers, [], 'tab-downloads OPFS must be cleaned after completion');
    } finally {
      try { popup?.close(); } catch {}
      try { cdp.close(); } catch {}
      try { service.close(); } catch {}
      try { page.close(); } catch {}
    }
  }, signal, { networkMode: 'direct' });
});

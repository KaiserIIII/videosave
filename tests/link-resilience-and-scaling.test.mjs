import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { promisify } from 'node:util';
import { prefetchRanges } from '../tools/range-prefetch.mjs';
import { computeBackoffMs, getRateTelemetry, resetRateTelemetry } from '../tools/rate-controller.mjs';
import { connectCdp, withEdge } from '../tools/edge-session.mjs';
import { createTestSandbox } from './test-sandbox.mjs';

const execFileAsync = promisify(execFile);

const project = fileURLToPath(new URL('../', import.meta.url));
const MiB = 1024 * 1024;

test('computeBackoffMs produces bounded jittered exponential delays', () => {
  for (let a = 0; a < 8; a++) {
    const val = computeBackoffMs(a, { baseMs: 250, maxMs: 8000 });
    assert.ok(val >= 50 && val <= 8000, `out of bounds: ${val}`);
  }
});

test('prefetchRanges survives repeated TCP resets, 503, and 429 on a CDN using Last-Modified without strong ETag', async t => {
  resetRateTelemetry();
  const payload = randomBytes(12 * MiB + 123);
  const staging = await mkdtemp(path.join(os.tmpdir(), 'videosave-resilience-'));
  t.after(() => rm(staging, { recursive: true, force: true, maxRetries: 5 }));

  const lastModified = 'Sun, 29 Nov 2026 06:00:00 GMT';
  let rangeCalls = 0;
  let injectedFaults = 0;
  let injected429 = 0;
  let injectedDrops = 0;

  const server = createServer((req, res) => {
    const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '');
    if (!range) return res.writeHead(200, { 'content-length': payload.length, 'last-modified': lastModified }).end(payload);
    const start = Number(range[1]);
    const end = Number(range[2]);
    if (start === 0 && end === 0) {
      return res.writeHead(206, {
        'accept-ranges': 'bytes',
        'content-range': `bytes 0-0/${payload.length}`,
        'content-length': 1,
        'last-modified': lastModified,
      }).end(payload.subarray(0, 1));
    }
    rangeCalls++;
    // Inject 1x HTTP 429 (Retry-After: 1), 2x HTTP 503, and 4x mid-body TCP resets (exceeding old 2-retry limit!)
    if (injected429 < 1 && rangeCalls === 2) {
      injected429++;
      return res.writeHead(429, { 'retry-after': '1' }).end();
    }
    if (injectedFaults < 2 && (rangeCalls === 3 || rangeCalls === 5)) {
      injectedFaults++;
      return res.writeHead(503).end();
    }
    res.writeHead(206, {
      'accept-ranges': 'bytes',
      'content-range': `bytes ${start}-${end}/${payload.length}`,
      'content-length': end - start + 1,
      'last-modified': lastModified,
    });
    if (injectedDrops < 4 && end - start > 128 * 1024 && rangeCalls % 2 === 0) {
      injectedDrops++;
      res.write(payload.subarray(start, start + 64 * 1024));
      setTimeout(() => res.destroy(), 15);
      return;
    }
    res.end(payload.subarray(start, end + 1));
  }).listen(0, '127.0.0.1');
  t.after(() => { server.closeAllConnections(); return new Promise(r => server.close(r)); });
  await once(server, 'listening');

  const url = new URL(`http://127.0.0.1:${server.address().port}/stress-lm.mp4`);
  const file = await prefetchRanges(url, [], staging, AbortSignal.timeout(30_000), () => {}, { connections: 6 });
  assert.ok(file, 'Last-Modified CDN without strong ETag must still use parallel Range');
  const saved = await readFile(file);
  assert.ok(saved.equals(payload), 'Recovered output must match source byte-for-byte after 7 injected faults');
  assert.equal(injected429, 1);
  assert.equal(injectedFaults, 2);
  assert.equal(injectedDrops, 4);
  const hostStats = getRateTelemetry().hosts.find(h => h.host === url.host);
  assert.ok(hostStats && hostStats.reconnects >= 4, `expected >=4 recorded reconnects, got ${JSON.stringify(hostStats)}`);
});

test('prefetchRanges dynamically splits a slow lagging range across idle fast workers', async t => {
  resetRateTelemetry();
  const payload = randomBytes(16 * MiB);
  const staging = await mkdtemp(path.join(os.tmpdir(), 'videosave-split-'));
  t.after(() => rm(staging, { recursive: true, force: true, maxRetries: 5 }));

  const etag = '"split-v1"';
  let slowStartTriggered = false;
  const timers = new Set();

  const server = createServer((req, res) => {
    const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '');
    const start = Number(range[1]);
    const end = Number(range[2]);
    res.writeHead(206, {
      'accept-ranges': 'bytes',
      'content-range': `bytes ${start}-${end}/${payload.length}`,
      'content-length': end - start + 1,
      etag,
    });
    if (start === 0 && end === 0) return res.end(payload.subarray(0, 1));
    // First worker on byte 0 gets throttled to a tiny trickle (64 KB/s) so fast peers must steal its tail!
    if (start === 0 && !slowStartTriggered) {
      slowStartTriggered = true;
      let pos = start;
      const iv = setInterval(() => {
        if (res.destroyed || res.writableEnded || pos > end) {
          clearInterval(iv);
          timers.delete(iv);
          if (!res.destroyed && !res.writableEnded) res.end();
          return;
        }
        const nextEnd = Math.min(end + 1, pos + 16 * 1024);
        res.write(payload.subarray(pos, nextEnd));
        pos = nextEnd;
      }, 250);
      timers.add(iv);
      res.on('close', () => { clearInterval(iv); timers.delete(iv); });
      return;
    }
    res.end(payload.subarray(start, end + 1));
  }).listen(0, '127.0.0.1');
  t.after(() => {
    for (const iv of timers) clearInterval(iv);
    server.closeAllConnections();
    return new Promise(r => server.close(r));
  });
  await once(server, 'listening');

  const url = new URL(`http://127.0.0.1:${server.address().port}/slow-tail.mp4`);
  const file = await prefetchRanges(url, [], staging, AbortSignal.timeout(25_000), () => {}, { connections: 4 });
  assert.ok(file);
  const saved = await readFile(file);
  assert.ok(saved.equals(payload), 'Dynamically split output must match source byte-for-byte');
  const hostStats = getRateTelemetry().hosts.find(h => h.host === url.host);
  assert.ok(hostStats && hostStats.splits >= 1, `expected dynamic range split >= 1, got ${JSON.stringify(hostStats)}`);
});

test('standalone browser extension accelerates 10 MiB direct MP4 with multi-connection Range + auto-reconnect without companion', {
  skip: process.platform !== 'win32',
  timeout: 60_000,
}, async t => {
  const sandbox = await createTestSandbox('browser-range-accel');
  const restoreEnv = sandbox.applyProcessEnv();
  t.after(async () => { restoreEnv(); await sandbox.cleanup(); });

  const payload = randomBytes(10 * MiB + 77);
  // Prepend valid MP4 ftyp header so content sniffers/browser accept it cleanly
  Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00,
    0x69, 0x73, 0x6f, 0x6d, 0x69, 0x73, 0x6f, 0x32]).copy(payload, 0);

  let rangeReqs = 0;
  let injected503 = false;
  let injectedDrop = false;
  const server = createServer((req, res) => {
    if (req.url !== '/big-direct.mp4') return res.writeHead(404).end();
    const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '');
    if (!range) return res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': payload.length }).end(payload);
    const start = Number(range[1]);
    const end = Number(range[2]);
    if (start === 0 && end === 0) {
      return res.writeHead(206, {
        'content-type': 'video/mp4',
        'accept-ranges': 'bytes',
        'content-range': `bytes 0-0/${payload.length}`,
        'content-length': 1,
        etag: '"browser-range-v1"',
      }).end(payload.subarray(0, 1));
    }
    rangeReqs++;
    if (!injected503 && rangeReqs === 2) {
      injected503 = true;
      return res.writeHead(503).end();
    }
    res.writeHead(206, {
      'content-type': 'video/mp4',
      'accept-ranges': 'bytes',
      'content-range': `bytes ${start}-${end}/${payload.length}`,
      'content-length': end - start + 1,
      etag: '"browser-range-v1"',
    });
    if (!injectedDrop && rangeReqs === 3) {
      injectedDrop = true;
      res.write(payload.subarray(start, start + 65536));
      setTimeout(() => res.destroy(), 20);
      return;
    }
    res.end(payload.subarray(start, end + 1));
  }).listen(0, '127.0.0.1');
  t.after(() => { server.closeAllConnections(); return new Promise(r => server.close(r)); });
  await once(server, 'listening');

  const signal = AbortSignal.timeout(50_000);
  const until = async fn => {
    while (!signal.aborted) {
      const val = await fn();
      if (val) return val;
      await sleep(150, undefined, { signal });
    }
    signal.throwIfAborted();
  };

  const url = `http://127.0.0.1:${server.address().port}/big-direct.mp4`;
  await withEdge([
    '--disable-features=DisableLoadExtensionCommandLineSwitch',
    '--load-extension=' + path.join(project, 'extension'),
  ], async ({ list }) => {
    const worker = await until(async () => (await list()).find(r => r.type === 'service_worker' && r.url.endsWith('/background.mjs')));
    const tab = (await list()).find(r => r.url === 'about:blank');
    const page = await connectCdp(tab.webSocketDebuggerUrl, signal);
    const service = await connectCdp(worker.webSocketDebuggerUrl, signal);
    try {
      await until(() => service.evaluate('Boolean(globalThis.chrome?.storage?.local && globalThis.chrome?.downloads)').catch(() => false));
      const popupUrl = new URL('/popup.html', worker.url).href;
      await page.send('Page.navigate', { url: popupUrl });
      await until(() => page.evaluate('document.readyState === "complete" && Boolean(document.querySelector("#manual-url"))').catch(() => false));
      const enq = await page.evaluate(`chrome.runtime.sendMessage({
        scope:'media-downloads', action:'enqueue',
        streams:[{url:${JSON.stringify(url)}, kind:'mp4', title:'BigDirectStress'}]
      })`);
      assert.ifError(enq.error);
      await until(async () => {
        const jobs = await service.evaluate('chrome.storage.local.get("downloadJobs").then(s => s.downloadJobs ?? [])');
        assert.notEqual(jobs[0]?.state, 'failed', jobs[0]?.note);
        return jobs[0]?.state === 'done';
      });
      const files = await service.evaluate('chrome.downloads.search({state:"complete"})');
      assert.equal(files.length, 1);
      const saved = await readFile(files[0].filename);
      assert.ok(saved.equals(payload), 'Browser multi-connection Range output must match 10 MiB source byte-for-byte');
      assert.ok(rangeReqs >= 5, `expected multi-chunk range requests, got ${rangeReqs}`);
      assert.equal(injected503, true);
      assert.equal(injectedDrop, true);
      // Confirm OPFS range-downloads staging was cleaned up cleanly after saving!
      const leftover = await service.evaluate(`(async () => {
        const root = await navigator.storage.getDirectory();
        const dir = await root.getDirectoryHandle('range-downloads');
        return Array.fromAsync(dir.keys());
      })()`);
      assert.deepEqual(leftover, []);
    } finally {
      page.close();
      service.close();
    }
  }, signal, { downloadsDirectory: sandbox.downloads });
});

test('extension/downloads.mjs auto-resumes recoverable browser drops, enforces per-host cap, and fails permanent errors immediately', async () => {
  const downloadsUrl = pathToFileURL(path.join(project, 'extension', 'downloads.mjs')).href;
  const script = `
    import assert from 'node:assert/strict';
    const store = { downloadJobs: [], downloadSettings: { concurrency: 24, accelerate: false } };
    const downloads = new Map();
    const listeners = { onChanged: [], onMessage: [], onAlarm: [], onStartup: [] };
    let nextDlId = 1;
    let resumeCalls = [];
    const alarms = new Map();

    globalThis.chrome = {
      runtime: {
        id: 'test-ext',
        getURL: p => 'chrome-extension://test-ext/' + p,
        onStartup: { addListener: fn => listeners.onStartup.push(fn) },
        onMessage: { addListener: fn => listeners.onMessage.push(fn) },
      },
      storage: {
        local: {
          async get(keys) {
            const list = Array.isArray(keys) ? keys : [keys];
            return Object.fromEntries(list.map(k => [k, store[k]]));
          },
          async set(patch) { Object.assign(store, patch); },
        },
      },
      alarms: {
        onAlarm: { addListener: fn => listeners.onAlarm.push(fn) },
        async get(name) { return alarms.get(name); },
        async create(name, info) { alarms.set(name, info); },
        async clear(name) { alarms.delete(name); },
      },
      downloads: {
        onChanged: { addListener: fn => listeners.onChanged.push(fn) },
        async download(opts) {
          const id = nextDlId++;
          downloads.set(id, {
            id, url: opts.url, filename: opts.filename, state: 'in_progress',
            bytesReceived: 1024 * 1024, totalBytes: 10 * 1024 * 1024, canResume: true, paused: false,
          });
          return id;
        },
        async search({ id }) { return downloads.has(id) ? [{ ...downloads.get(id) }] : []; },
        async resume(id) {
          resumeCalls.push(id);
          const item = downloads.get(id);
          item.state = 'in_progress';
          item.error = undefined;
          item.paused = false;
          item.bytesReceived = item.totalBytes;
          setTimeout(() => {
            item.state = 'complete';
            listeners.onChanged.forEach(fn => fn({ id, state: { current: 'complete' } }));
          }, 50);
        },
        async pause(id) { const item = downloads.get(id); if (item) item.paused = true; },
        async cancel(id) { const item = downloads.get(id); if (item) item.state = 'interrupted'; },
      },
    };

    const { registerDownloads } = await import(${JSON.stringify(downloadsUrl)});
    registerDownloads();
    const send = msg => new Promise((resolve, reject) => {
      listeners.onMessage[0](msg, { id: 'test-ext' }, res => res?.error ? reject(new Error(res.error)) : resolve(res));
    });

    // 1. Per-host dynamic concurrency governor: enqueue 5 jobs on host-a + 1 on host-b with concurrency=24.
    const { jobs: afterEnq } = await send({
      scope: 'media-downloads', action: 'enqueue',
      streams: [
        { url: 'https://host-a.example/v1.mp4', kind: 'mp4', title: 'A1' },
        { url: 'https://host-a.example/v2.mp4', kind: 'mp4', title: 'A2' },
        { url: 'https://host-a.example/v3.mp4', kind: 'mp4', title: 'A3' },
        { url: 'https://host-a.example/v4.mp4', kind: 'mp4', title: 'A4' },
        { url: 'https://host-a.example/v5.mp4', kind: 'mp4', title: 'A5' },
        { url: 'https://host-b.example/b1.mp4', kind: 'mp4', title: 'B1' },
      ],
    });
    const activeHostA = afterEnq.filter(j => j.stream.url.includes('host-a') && j.state === 'downloading');
    const queuedHostA = afterEnq.filter(j => j.stream.url.includes('host-a') && j.state === 'queued');
    const activeHostB = afterEnq.filter(j => j.stream.url.includes('host-b') && j.state === 'downloading');
    assert.equal(activeHostA.length, 3, 'single host must be capped at initial policy limit 3');
    assert.equal(queuedHostA.length, 2, 'remaining same-host tasks stay queued cleanly');
    assert.equal(activeHostB.length, 1, 'different host must start in parallel immediately');

    // 2. Recoverable browser interruption (NETWORK_FAILED + canResume:true) must auto-resume instead of failing!
    const targetJob = activeHostA[0];
    const targetDl = downloads.get(targetJob.files[0].id);
    targetDl.state = 'interrupted';
    targetDl.error = 'NETWORK_FAILED';
    targetDl.canResume = true;
    listeners.onChanged.forEach(fn => fn({ id: targetDl.id, state: { current: 'interrupted' }, error: { current: 'NETWORK_FAILED' } }));

    // 3. Permanent error (SERVER_FORBIDDEN) must fail immediately without calling resume().
    const permJob = activeHostB[0];
    const permDl = downloads.get(permJob.files[0].id);
    permDl.state = 'interrupted';
    permDl.error = 'SERVER_FORBIDDEN';
    permDl.canResume = true;
    listeners.onChanged.forEach(fn => fn({ id: permDl.id, state: { current: 'interrupted' }, error: { current: 'SERVER_FORBIDDEN' } }));

    const deadline = Date.now() + 6000;
    while (Date.now() < deadline) {
      const recovered = store.downloadJobs.find(j => j.id === targetJob.id);
      const failedPerm = store.downloadJobs.find(j => j.id === permJob.id);
      if (recovered?.state === 'done' && failedPerm?.state === 'failed') break;
      await new Promise(r => setTimeout(r, 120));
    }
    const recovered = store.downloadJobs.find(j => j.id === targetJob.id);
    const failedPerm = store.downloadJobs.find(j => j.id === permJob.id);
    assert.equal(recovered?.state, 'done', 'recoverable NETWORK_FAILED must auto-resume to done: ' + JSON.stringify(recovered));
    assert.ok(resumeCalls.includes(targetDl.id), 'downloads.resume must be invoked automatically');
    assert.equal(failedPerm?.state, 'failed', 'SERVER_FORBIDDEN must fail immediately');
    assert.ok(!resumeCalls.includes(permDl.id), 'permanent error must never auto-resume');
    process.exit(0);
  `;
  const { stderr } = await execFileAsync(process.execPath, ['--input-type=module', '-e', script], { timeout: 15_000 });
  assert.equal(stderr.trim(), '');
});

test('P0 Range validator safety: forbids size-only parallel stitching and rejects ETag/Last-Modified change, disappearance, 200, and 416', async t => {
  resetRateTelemetry();
  const payloadV1 = randomBytes(10 * MiB);
  const payloadV2 = randomBytes(10 * MiB); // Identical size, completely different bytes!
  assert.equal(payloadV1.length, payloadV2.length);
  const lmV1 = 'Sun, 29 Nov 2026 06:00:00 GMT';
  const lmV2 = 'Sun, 29 Nov 2026 07:00:00 GMT';

  const scenarios = [
    'no-validator',
    'weak-etag-only',
    'etag-changed-same-size',
    'lm-changed-same-size',
    'lm-disappeared',
    'status-200-on-if-range',
    'status-416-on-chunk',
  ];

  for (const mode of scenarios) {
    await t.test(mode, async subT => {
      const staging = await mkdtemp(path.join(os.tmpdir(), `vs-val-${mode}-`));
      const recovery = path.join(staging, 'recovery');
      subT.after(() => rm(staging, { recursive: true, force: true, maxRetries: 5 }));
      let chunkCalls = 0;
      const server = createServer((req, res) => {
        const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '');
        if (!range) {
          return res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': payloadV2.length }).end(payloadV2);
        }
        const start = Number(range[1]);
        const end = Number(range[2]);
        const isProbe = start === 0 && end === 0;
        if (!isProbe) chunkCalls++;

        if (mode === 'no-validator') {
          return res.writeHead(206, {
            'accept-ranges': 'bytes',
            'content-range': `bytes ${start}-${end}/${payloadV1.length}`,
            'content-length': end - start + 1,
          }).end(payloadV1.subarray(start, end + 1));
        }
        if (mode === 'weak-etag-only') {
          return res.writeHead(206, {
            'accept-ranges': 'bytes',
            etag: 'W/"weak-v1"',
            'content-range': `bytes ${start}-${end}/${payloadV1.length}`,
            'content-length': end - start + 1,
          }).end(payloadV1.subarray(start, end + 1));
        }
        if (mode === 'etag-changed-same-size') {
          const flipped = !isProbe && chunkCalls >= 2;
          const body = flipped ? payloadV2 : payloadV1;
          return res.writeHead(206, {
            'accept-ranges': 'bytes',
            etag: flipped ? '"v2-same-size"' : '"v1-same-size"',
            'content-range': `bytes ${start}-${end}/${body.length}`,
            'content-length': end - start + 1,
          }).end(body.subarray(start, end + 1));
        }
        if (mode === 'lm-changed-same-size') {
          const flipped = !isProbe && chunkCalls >= 2;
          const body = flipped ? payloadV2 : payloadV1;
          return res.writeHead(206, {
            'accept-ranges': 'bytes',
            'last-modified': flipped ? lmV2 : lmV1,
            'content-range': `bytes ${start}-${end}/${body.length}`,
            'content-length': end - start + 1,
          }).end(body.subarray(start, end + 1));
        }
        if (mode === 'lm-disappeared') {
          const droppedLm = !isProbe && chunkCalls >= 2;
          const headers = {
            'accept-ranges': 'bytes',
            'content-range': `bytes ${start}-${end}/${payloadV1.length}`,
            'content-length': end - start + 1,
            ...(!droppedLm ? { 'last-modified': lmV1 } : {}),
          };
          return res.writeHead(206, headers).end((droppedLm ? payloadV2 : payloadV1).subarray(start, end + 1));
        }
        if (mode === 'status-200-on-if-range') {
          if (!isProbe && chunkCalls >= 2) {
            return res.writeHead(200, { 'content-length': payloadV2.length, etag: '"v2"' }).end(payloadV2);
          }
          return res.writeHead(206, {
            'accept-ranges': 'bytes',
            etag: '"v1"',
            'content-range': `bytes ${start}-${end}/${payloadV1.length}`,
            'content-length': end - start + 1,
          }).end(payloadV1.subarray(start, end + 1));
        }
        if (mode === 'status-416-on-chunk') {
          if (!isProbe && chunkCalls >= 2) {
            return res.writeHead(416, { 'content-range': `bytes */${payloadV1.length}` }).end();
          }
          return res.writeHead(206, {
            'accept-ranges': 'bytes',
            etag: '"v1"',
            'content-range': `bytes ${start}-${end}/${payloadV1.length}`,
            'content-length': end - start + 1,
          }).end(payloadV1.subarray(start, end + 1));
        }
      }).listen(0, '127.0.0.1');
      subT.after(() => { server.closeAllConnections(); return new Promise(r => server.close(r)); });
      await once(server, 'listening');

      const url = new URL(`http://127.0.0.1:${server.address().port}/${mode}.mp4`);
      const file = await prefetchRanges(url, [], staging, AbortSignal.timeout(15_000), () => {}, { connections: 4, recovery });
      assert.equal(file, null, `${mode}: must refuse unsafe parallel stitching and return null`);
      if (mode === 'no-validator' || mode === 'weak-etag-only') {
        assert.equal(chunkCalls, 0, `${mode}: must not issue parallel chunk requests without strong ETag or Last-Modified`);
        // With stageFull=true, it safely falls back to clean single-connection full 200 OK download.
        const safeFull = await prefetchRanges(url, [], staging, AbortSignal.timeout(15_000), () => {}, { connections: 4, stageFull: true });
        assert.ok(safeFull, `${mode}: stageFull must downgrade cleanly to single-connection 200 OK`);
        assert.ok((await readFile(safeFull)).equals(payloadV2), `${mode}: downgraded full file must match clean V2`);
      } else {
        // Stale checkpoint directory MUST be wiped when resource changed mid-transfer!
        const recEntries = await readdir(recovery).catch(() => []);
        assert.deepEqual(recEntries, [], `${mode}: stale checkpoint must be wiped on resource mismatch`);
      }
    });
  }
});

test('strict rate-limit Retry-After compliance, immediate HTTP 403 stop, and zero needless reconnects on steady low-bandwidth link', async t => {
  await t.test('HTTP 403 aborts immediately without retrying or rotating sockets', async subT => {
    resetRateTelemetry();
    const payload = randomBytes(10 * MiB);
    const staging = await mkdtemp(path.join(os.tmpdir(), 'vs-403-'));
    subT.after(() => rm(staging, { recursive: true, force: true, maxRetries: 5 }));
    let chunkReqs = 0;
    const server = createServer((req, res) => {
      const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '');
      const start = Number(range?.[1] ?? 0);
      const end = Number(range?.[2] ?? 0);
      if (start === 0 && end === 0) {
        return res.writeHead(206, {
          'accept-ranges': 'bytes', etag: '"auth-v1"',
          'content-range': `bytes 0-0/${payload.length}`, 'content-length': 1,
        }).end(payload.subarray(0, 1));
      }
      chunkReqs++;
      res.writeHead(403).end('Forbidden');
    }).listen(0, '127.0.0.1');
    subT.after(() => { server.closeAllConnections(); return new Promise(r => server.close(r)); });
    await once(server, 'listening');

    const url = new URL(`http://127.0.0.1:${server.address().port}/denied.mp4`);
    await assert.rejects(
      prefetchRanges(url, [], staging, AbortSignal.timeout(10_000), () => {}, { connections: 2 }),
      err => err?.code === 'MEDIA_ACCESS_RESTRICTED' || err?.status === 403,
    );
    assert.ok(chunkReqs <= 2, `HTTP 403 must stop immediately without retries, got ${chunkReqs} chunk requests`);
  });

  await t.test('429 Retry-After pauses all workers and suppresses tail splits', async subT => {
    resetRateTelemetry();
    const payload = randomBytes(10 * MiB);
    const staging = await mkdtemp(path.join(os.tmpdir(), 'vs-429-'));
    subT.after(() => rm(staging, { recursive: true, force: true, maxRetries: 5 }));
    let sent429At = 0;
    let earliestPost429Req = Infinity;
    let calls = 0;
    const server = createServer((req, res) => {
      const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '');
      const start = Number(range[1]);
      const end = Number(range[2]);
      if (start === 0 && end === 0) {
        return res.writeHead(206, {
          'accept-ranges': 'bytes', etag: '"rl-v1"',
          'content-range': `bytes 0-0/${payload.length}`, 'content-length': 1,
        }).end(payload.subarray(0, 1));
      }
      calls++;
      if (!sent429At && calls === 1) {
        sent429At = Date.now();
        return res.writeHead(429, { 'retry-after': '2' }).end();
      }
      if (sent429At && Date.now() - sent429At > 500) {
        earliestPost429Req = Math.min(earliestPost429Req, Date.now() - sent429At);
      }
      res.writeHead(206, {
        'accept-ranges': 'bytes', etag: '"rl-v1"',
        'content-range': `bytes ${start}-${end}/${payload.length}`, 'content-length': end - start + 1,
      }).end(payload.subarray(start, end + 1));
    }).listen(0, '127.0.0.1');
    subT.after(() => { server.closeAllConnections(); return new Promise(r => server.close(r)); });
    await once(server, 'listening');

    const url = new URL(`http://127.0.0.1:${server.address().port}/rl.mp4`);
    const t0 = Date.now();
    const file = await prefetchRanges(url, [], staging, AbortSignal.timeout(15_000), () => {}, { connections: 4 });
    const elapsed = Date.now() - t0;
    assert.ok(file);
    assert.ok((await readFile(file)).equals(payload));
    assert.ok(elapsed >= 1850, `must honor Retry-After: 2 (elapsed=${elapsed}ms)`);
    const stats = getRateTelemetry().hosts.find(h => h.host === url.host);
    assert.equal(stats?.splits ?? 0, 0, 'must not amplify load with tail splits while throttled');
  });

  await t.test('steady low-bandwidth link (140 KB/s per socket) produces zero needless reconnects or splits', async subT => {
    resetRateTelemetry();
    // 8 MiB across 4 connections = 2 MiB/chunk; at ~140 KB/s per socket -> ~4.5s if paced cleanly with 350 KB/s?
    // Keep total test duration ~5.5s: 8 MiB / 4 workers = 2 MiB per worker; use 400 KB/s? Wait: threshold is 256 KB/s!
    // To stay strictly below 256 KB/s (e.g. 200 KB/s per socket) AND exceed the 4000ms slowCheck window:
    // Actually 8 MiB / 8 workers = 1 MiB per worker -> at 180 KB/s per worker, each worker runs ~5.7 seconds (> 4000ms slowCheck window!)
    // so slowCheck WILL fire at 4000ms and MUST NOT evict or split any healthy steady 180 KB/s socket!
    const payload = randomBytes(8 * MiB);
    const staging = await mkdtemp(path.join(os.tmpdir(), 'vs-lowbw-'));
    subT.after(() => rm(staging, { recursive: true, force: true, maxRetries: 5 }));
    const timers = new Set();
    let chunkReqs = 0;
    const server = createServer((req, res) => {
      const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '');
      const start = Number(range[1]);
      const end = Number(range[2]);
      res.writeHead(206, {
        'accept-ranges': 'bytes', etag: '"lowbw-v1"',
        'content-range': `bytes ${start}-${end}/${payload.length}`, 'content-length': end - start + 1,
      });
      if (start === 0 && end === 0) return res.end(payload.subarray(0, 1));
      chunkReqs++;
      let pos = start;
      // 18 KB every 100ms = 180 KB/s steady low-bandwidth (< 256 KB/s peer threshold, runs ~5.8s > 4s slowCheck).
      const iv = setInterval(() => {
        if (res.destroyed || res.writableEnded || pos > end) {
          clearInterval(iv);
          timers.delete(iv);
          if (!res.destroyed && !res.writableEnded) res.end();
          return;
        }
        const nextEnd = Math.min(end + 1, pos + 18 * 1024);
        res.write(payload.subarray(pos, nextEnd));
        pos = nextEnd;
      }, 100);
      timers.add(iv);
      res.on('close', () => { clearInterval(iv); timers.delete(iv); });
    }).listen(0, '127.0.0.1');
    subT.after(() => {
      for (const iv of timers) clearInterval(iv);
      server.closeAllConnections();
      return new Promise(r => server.close(r));
    });
    await once(server, 'listening');

    const url = new URL(`http://127.0.0.1:${server.address().port}/steady-lowbw.mp4`);
    const file = await prefetchRanges(url, [], staging, AbortSignal.timeout(20_000), () => {}, { connections: 8 });
    assert.ok(file);
    assert.ok((await readFile(file)).equals(payload));
    assert.equal(chunkReqs, 8, `expected exactly 8 chunk requests with zero needless reconnects, got ${chunkReqs}`);
    const stats = getRateTelemetry().hosts.find(h => h.host === url.host);
    assert.equal(stats?.reconnects ?? 0, 0, `steady low-bandwidth link must have 0 reconnects, got ${JSON.stringify(stats)}`);
    assert.equal(stats?.splits ?? 0, 0, `steady low-bandwidth link must have 0 splits, got ${JSON.stringify(stats)}`);
  });
});

test('browser OPFS lifecycle: pause/resume with SHA-256 corrupt-chunk self-heal, same-size version-flip downgrade, and cancel cleanup', {
  skip: process.platform !== 'win32',
  timeout: 90_000,
}, async t => {
  const sandbox = await createTestSandbox('browser-opfs-lifecycle');
  const restoreEnv = sandbox.applyProcessEnv();
  t.after(async () => { restoreEnv(); await sandbox.cleanup(); });

  const mp4Header = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00,
    0x69, 0x73, 0x6f, 0x6d, 0x69, 0x73, 0x6f, 0x32]);
  const payload = randomBytes(10 * MiB); // 5 chunks of 2 MiB
  mp4Header.copy(payload, 0);
  const payloadV2 = randomBytes(10 * MiB); // Same size, different bytes!
  mp4Header.copy(payloadV2, 0);

  const chunkReqCounts = new Map();
  let holdChunk2 = true;
  let releaseHold;
  const heldResponses = new Set();
  let flipChunkCalls = 0;

  const server = createServer((req, res) => {
    const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '');
    if (req.url === '/no-validator.mp4') {
      if (!range) return res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': payloadV2.length }).end(payloadV2);
      const s = Number(range[1]), e = Number(range[2]);
      return res.writeHead(206, { 'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'content-range': `bytes ${s}-${e}/${payloadV2.length}`, 'content-length': e - s + 1 })
        .end(payloadV2.subarray(s, e + 1));
    }
    if (req.url === '/version-flip.mp4') {
      if (!range) return res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': payloadV2.length }).end(payloadV2);
      const s = Number(range[1]), e = Number(range[2]);
      if (s === 0 && e === 0) {
        return res.writeHead(206, { 'content-type': 'video/mp4', 'last-modified': 'Sun, 29 Nov 2026 06:00:00 GMT',
          'content-range': `bytes 0-0/${payload.length}`, 'content-length': 1 }).end(payload.subarray(0, 1));
      }
      flipChunkCalls++;
      if (flipChunkCalls >= 2) {
        // Resource changed mid-transfer to same-size V2 with new Last-Modified!
        return res.writeHead(206, { 'content-type': 'video/mp4', 'last-modified': 'Sun, 29 Nov 2026 07:00:00 GMT',
          'content-range': `bytes ${s}-${e}/${payloadV2.length}`, 'content-length': e - s + 1 }).end(payloadV2.subarray(s, e + 1));
      }
      return res.writeHead(206, { 'content-type': 'video/mp4', 'last-modified': 'Sun, 29 Nov 2026 06:00:00 GMT',
        'content-range': `bytes ${s}-${e}/${payload.length}`, 'content-length': e - s + 1 }).end(payload.subarray(s, e + 1));
    }
    if (req.url === '/pause-resume.mp4') {
      if (!range) return res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': payload.length }).end(payload);
      const s = Number(range[1]), e = Number(range[2]);
      const headers = { 'content-type': 'video/mp4', 'accept-ranges': 'bytes', etag: '"pause-v1"',
        'content-range': `bytes ${s}-${e}/${payload.length}`, 'content-length': e - s + 1 };
      if (s === 0 && e === 0) return res.writeHead(206, headers).end(payload.subarray(0, 1));
      const chunkIdx = Math.floor(s / (2 * MiB));
      chunkReqCounts.set(chunkIdx, (chunkReqCounts.get(chunkIdx) || 0) + 1);
      if (holdChunk2 && chunkIdx >= 2) {
        res.writeHead(206, headers);
        res.write(payload.subarray(s, s + 16384));
        heldResponses.add(res);
        res.on('close', () => heldResponses.delete(res));
        return;
      }
      return res.writeHead(206, headers).end(payload.subarray(s, e + 1));
    }
    res.writeHead(404).end();
  }).listen(0, '127.0.0.1');
  t.after(() => {
    for (const r of heldResponses) r.destroy();
    server.closeAllConnections();
    return new Promise(r => server.close(r));
  });
  await once(server, 'listening');

  const signal = AbortSignal.timeout(75_000);
  const until = async fn => {
    while (!signal.aborted) {
      const val = await fn();
      if (val) return val;
      await sleep(150, undefined, { signal });
    }
    signal.throwIfAborted();
  };

  const base = `http://127.0.0.1:${server.address().port}`;
  await withEdge([
    '--disable-features=DisableLoadExtensionCommandLineSwitch',
    '--load-extension=' + path.join(project, 'extension'),
  ], async ({ list }) => {
    const worker = await until(async () => (await list()).find(r => r.type === 'service_worker' && r.url.endsWith('/background.mjs')));
    const tab = (await list()).find(r => r.url === 'about:blank');
    const page = await connectCdp(tab.webSocketDebuggerUrl, signal);
    const service = await connectCdp(worker.webSocketDebuggerUrl, signal);
    try {
      await until(() => service.evaluate('Boolean(globalThis.chrome?.storage?.local && globalThis.chrome?.downloads)').catch(() => false));
      const popupUrl = new URL('/popup.html', worker.url).href;
      await page.send('Page.navigate', { url: popupUrl });
      await until(() => page.evaluate('document.readyState === "complete" && Boolean(document.querySelector("#manual-url"))').catch(() => false));

      // 1. Pause active browserRange after chunks 0 & 1 persist to OPFS, tamper chunk 0, resume & verify chunk 1 is reused!
      await page.evaluate(`chrome.runtime.sendMessage({
        scope:'media-downloads', action:'enqueue',
        streams:[{url:${JSON.stringify(base + '/pause-resume.mp4')}, kind:'mp4', title:'PauseResumeTest'}]
      })`);
      const jobInfo = await until(async () => {
        const jobs = await service.evaluate('chrome.storage.local.get("downloadJobs").then(s => s.downloadJobs ?? [])');
        const job = jobs.find(j => j.title === 'PauseResumeTest');
        if (!job?.attemptId) return null;
        const keys = await service.evaluate(`(async () => {
          try {
            const root = await navigator.storage.getDirectory();
            const dir = await root.getDirectoryHandle('range-downloads');
            const partDir = await dir.getDirectoryHandle('parts-' + ${JSON.stringify(job.attemptId)});
            return await Array.fromAsync(partDir.keys());
          } catch { return []; }
        })()`);
        return keys.includes('chunk-00000000.sha256') && keys.includes('chunk-00000001.sha256') ? job : null;
      });
      await page.evaluate(`chrome.runtime.sendMessage({ scope:'media-downloads', action:'pause', id:${JSON.stringify(jobInfo.id)} })`);
      await until(async () => {
        const jobs = await service.evaluate('chrome.storage.local.get("downloadJobs").then(s => s.downloadJobs ?? [])');
        return jobs.find(j => j.id === jobInfo.id)?.state === 'paused';
      });
      // Tamper 1 byte of chunk-00000000 in OPFS to simulate disk corruption across SW/browser restart.
      await service.evaluate(`(async () => {
        const root = await navigator.storage.getDirectory();
        const dir = await root.getDirectoryHandle('range-downloads');
        const partDir = await dir.getDirectoryHandle('parts-' + ${JSON.stringify(jobInfo.attemptId)});
        const fh = await partDir.getFileHandle('chunk-00000000');
        const orig = new Uint8Array(await (await fh.getFile()).arrayBuffer());
        orig[100] ^= 0xff;
        const w = await fh.createWritable();
        await w.write(orig);
        await w.close();
      })()`);
      const chunk0BeforeResume = chunkReqCounts.get(0) || 0;
      const chunk1BeforeResume = chunkReqCounts.get(1) || 0;
      holdChunk2 = false;
      for (const r of heldResponses) r.destroy();
      await page.evaluate(`chrome.runtime.sendMessage({ scope:'media-downloads', action:'resume', id:${JSON.stringify(jobInfo.id)} })`);
      await until(async () => {
        const jobs = await service.evaluate('chrome.storage.local.get("downloadJobs").then(s => s.downloadJobs ?? [])');
        const j = jobs.find(x => x.id === jobInfo.id);
        assert.notEqual(j?.state, 'failed', j?.note);
        return j?.state === 'done';
      });
      // Chunk 0 was tampered -> MUST be re-downloaded; Chunk 1 was intact SHA-256 -> MUST be reused (0 extra requests)!
      assert.equal(chunkReqCounts.get(0), chunk0BeforeResume + 1, 'tampered chunk 0 must be re-fetched');
      assert.equal(chunkReqCounts.get(1), chunk1BeforeResume, 'intact chunk 1 must be reused from OPFS without re-downloading');
      const doneFiles = await service.evaluate('chrome.downloads.search({state:"complete"})');
      const pauseFile = doneFiles.find(f => f.filename.includes('PauseResumeTest'));
      assert.ok(pauseFile);
      assert.ok((await readFile(pauseFile.filename)).equals(payload), 'resumed output must match source byte-for-byte');

      // 2. Same-size version-flip mid-download MUST wipe OPFS and fall back to clean single-connection V2!
      await page.evaluate(`chrome.runtime.sendMessage({
        scope:'media-downloads', action:'enqueue',
        streams:[{url:${JSON.stringify(base + '/version-flip.mp4')}, kind:'mp4', title:'VersionFlipTest'}]
      })`);
      await until(async () => {
        const jobs = await service.evaluate('chrome.storage.local.get("downloadJobs").then(s => s.downloadJobs ?? [])');
        const j = jobs.find(x => x.title === 'VersionFlipTest');
        assert.notEqual(j?.state, 'failed', j?.note);
        return j?.state === 'done';
      });
      const files2 = await service.evaluate('chrome.downloads.search({state:"complete"})');
      const flipFile = files2.find(f => f.filename.includes('VersionFlipTest'));
      assert.ok(flipFile);
      assert.ok((await readFile(flipFile.filename)).equals(payloadV2), 'version-flip fallback must save 100% clean V2, never V1+V2 mixed');

      // 3. No-validator 10 MiB direct file MUST downgrade cleanly to native single-connection download.
      await page.evaluate(`chrome.runtime.sendMessage({
        scope:'media-downloads', action:'enqueue',
        streams:[{url:${JSON.stringify(base + '/no-validator.mp4')}, kind:'mp4', title:'NoValidatorTest'}]
      })`);
      await until(async () => {
        const jobs = await service.evaluate('chrome.storage.local.get("downloadJobs").then(s => s.downloadJobs ?? [])');
        const j = jobs.find(x => x.title === 'NoValidatorTest');
        assert.notEqual(j?.state, 'failed', j?.note);
        return j?.state === 'done';
      });
      const files3 = await service.evaluate('chrome.downloads.search({state:"complete"})');
      const noValFile = files3.find(f => f.filename.includes('NoValidatorTest'));
      assert.ok((await readFile(noValFile.filename)).equals(payloadV2));

      // 4. Cancel mid-download MUST abort and leave zero OPFS range-downloads residue.
      holdChunk2 = true;
      await page.evaluate(`chrome.runtime.sendMessage({
        scope:'media-downloads', action:'enqueue',
        streams:[{url:${JSON.stringify(base + '/pause-resume.mp4')}, kind:'mp4', title:'CancelCleanupTest'}]
      })`);
      const cancelJob = await until(async () => {
        const jobs = await service.evaluate('chrome.storage.local.get("downloadJobs").then(s => s.downloadJobs ?? [])');
        const j = jobs.find(x => x.title === 'CancelCleanupTest');
        return j?.state === 'processing' && j.bytes > 0 ? j : null;
      });
      await page.evaluate(`chrome.runtime.sendMessage({ scope:'media-downloads', action:'cancel', id:${JSON.stringify(cancelJob.id)} })`);
      await until(async () => {
        const jobs = await service.evaluate('chrome.storage.local.get("downloadJobs").then(s => s.downloadJobs ?? [])');
        return jobs.find(x => x.id === cancelJob.id)?.state === 'cancelled';
      });
      const leftover = await service.evaluate(`(async () => {
        const root = await navigator.storage.getDirectory();
        const dir = await root.getDirectoryHandle('range-downloads');
        return Array.fromAsync(dir.keys());
      })()`);
      assert.deepEqual(leftover, [], 'all OPFS staging directories must be cleaned up after completion and cancel');
    } finally {
      page.close();
      service.close();
    }
  }, signal, { downloadsDirectory: sandbox.downloads });
});

test('extension/downloads.mjs startup recovery, disk-full (FILE_NO_SPACE), and offline-to-online auto-resume', async () => {
  const downloadsUrl = pathToFileURL(path.join(project, 'extension', 'downloads.mjs')).href;
  const script = `
    import assert from 'node:assert/strict';
    let online = false;
    Object.defineProperty(globalThis, 'navigator', { value: { get onLine() { return online; } }, configurable: true });
    const onlineListeners = [];
    globalThis.addEventListener = (ev, fn) => { if (ev === 'online') onlineListeners.push(fn); };

    const store = {
      downloadJobs: [
        { id: 'restart-blob', attemptId: 'att-blob', stream: { url: 'https://cdn.example/r.mp4', kind: 'mp4' }, title: 'RestartBlob',
          settings: { accelerate: true, connections: 4 }, state: 'downloading', browserRange: true, rangeUrl: 'blob:dead', files: [{ id: 99 }] },
        { id: 'restart-starting', attemptId: 'att-start', stream: { url: 'https://cdn.example/s.mp4', kind: 'mp4' }, title: 'RestartStart',
          settings: { accelerate: false }, state: 'starting', files: [] },
      ],
      downloadSettings: { concurrency: 24, accelerate: false },
    };
    const downloads = new Map();
    const listeners = { onChanged: [], onMessage: [], onAlarm: [], onStartup: [] };
    let nextDlId = 1;
    let resumeCalls = [];
    const alarms = new Map();

    globalThis.chrome = {
      runtime: {
        id: 'test-ext',
        getURL: p => 'chrome-extension://test-ext/' + p,
        onStartup: { addListener: fn => listeners.onStartup.push(fn) },
        onMessage: { addListener: fn => listeners.onMessage.push(fn) },
      },
      storage: {
        local: {
          async get(keys) {
            const list = Array.isArray(keys) ? keys : [keys];
            return Object.fromEntries(list.map(k => [k, store[k]]));
          },
          async set(patch) { Object.assign(store, patch); },
        },
      },
      alarms: {
        onAlarm: { addListener: fn => listeners.onAlarm.push(fn) },
        async get(name) { return alarms.get(name); },
        async create(name, info) { alarms.set(name, info); },
        async clear(name) { alarms.delete(name); },
      },
      downloads: {
        onChanged: { addListener: fn => listeners.onChanged.push(fn) },
        async download(opts) {
          const id = nextDlId++;
          downloads.set(id, { id, url: opts.url, filename: opts.filename, state: 'in_progress',
            bytesReceived: 512 * 1024, totalBytes: 2 * 1024 * 1024, canResume: true, paused: false });
          return id;
        },
        async search({ id }) { return downloads.has(id) ? [{ ...downloads.get(id) }] : []; },
        async resume(id) {
          resumeCalls.push(id);
          const item = downloads.get(id);
          item.state = 'complete';
          item.bytesReceived = item.totalBytes;
          listeners.onChanged.forEach(fn => fn({ id, state: { current: 'complete' } }));
        },
        async pause() {},
        async cancel() {},
      },
    };

    const { registerDownloads } = await import(${JSON.stringify(downloadsUrl)});
    registerDownloads();
    const send = msg => new Promise((resolve, reject) => {
      listeners.onMessage[0](msg, { id: 'test-ext' }, res => res?.error ? reject(new Error(res.error)) : resolve(res));
    });

    // 1. Browser restart: starting -> failed; downloading with dead blob rangeUrl -> re-enters OPFS processing (never marked done!).
    listeners.onStartup.forEach(fn => fn());
    await new Promise(r => setTimeout(r, 150));
    const startJob = store.downloadJobs.find(j => j.id === 'restart-starting');
    const blobJob = store.downloadJobs.find(j => j.id === 'restart-blob');
    assert.equal(startJob.state, 'failed');
    assert.notEqual(blobJob.state, 'done', 'dead blob URL after restart must never report done');
    assert.equal(blobJob.rangeUrl, undefined, 'dead blob URL must be cleared on startup');

    // 2. FILE_NO_SPACE fails immediately with disk-space error and zero resume attempts.
    const { jobs: j1 } = await send({
      scope: 'media-downloads', action: 'enqueue',
      streams: [{ url: 'https://disk.example/big.mp4', kind: 'mp4', title: 'DiskFull' }],
    });
    const diskJob = j1.find(j => j.title === 'DiskFull');
    const diskDl = downloads.get(diskJob.files[0].id);
    diskDl.state = 'interrupted';
    diskDl.error = 'FILE_NO_SPACE';
    diskDl.canResume = true;
    listeners.onChanged.forEach(fn => fn({ id: diskDl.id, state: { current: 'interrupted' }, error: { current: 'FILE_NO_SPACE' } }));
    await new Promise(r => setTimeout(r, 200));
    const diskAfter = store.downloadJobs.find(j => j.id === diskJob.id);
    assert.equal(diskAfter.state, 'failed');
    assert.match(diskAfter.note, /磁盘空间不足/);
    assert.ok(!resumeCalls.includes(diskDl.id));

    // 3. Offline drop waits cleanly until online event, then auto-resumes to done.
    const { jobs: j2 } = await send({
      scope: 'media-downloads', action: 'enqueue',
      streams: [{ url: 'https://net.example/movie.mp4', kind: 'mp4', title: 'OfflineDrop' }],
    });
    const netJob = j2.find(j => j.title === 'OfflineDrop');
    const netDl = downloads.get(netJob.files[0].id);
    netDl.state = 'interrupted';
    netDl.error = 'NETWORK_DISCONNECTED';
    netDl.canResume = true;
    listeners.onChanged.forEach(fn => fn({ id: netDl.id, state: { current: 'interrupted' }, error: { current: 'NETWORK_DISCONNECTED' } }));
    await new Promise(r => setTimeout(r, 1800));
    // Still offline -> must NOT have burned resume calls yet!
    assert.ok(!resumeCalls.includes(netDl.id), 'must wait while navigator.onLine is false');
    online = true;
    onlineListeners.forEach(fn => fn());
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && store.downloadJobs.find(j => j.id === netJob.id)?.state !== 'done') {
      await new Promise(r => setTimeout(r, 100));
    }
    assert.equal(store.downloadJobs.find(j => j.id === netJob.id)?.state, 'done');
    assert.ok(resumeCalls.includes(netDl.id));
    process.exit(0);
  `;
  const { stderr } = await execFileAsync(process.execPath, ['--input-type=module', '-e', script], { timeout: 15_000 });
  assert.equal(stderr.trim(), '');
});

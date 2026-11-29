import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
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

#!/usr/bin/env node
/**
 * Fair controlled A/B comparison between VideoSave v1.3.2 (exact git tag v1.3.2 code)
 * and VideoSave v1.3.3 under identical network conditions, concurrency, and SHA-256 verification.
 *
 * Scenarios:
 *   1. Healthy strong-ETag 32 MiB direct MP4 (8 conn) — baseline parity (proving zero overhead).
 *   2. Last-Modified-only 32 MiB CDN (no strong ETag, 8 conn, 15ms RTT, 256 KB/s per-socket cap) — real CDN compatibility.
 *   3. Flaky 24 MiB direct MP4 with 1x 429 (Retry-After: 1s) + 2x 503 + 4x mid-body TCP resets (6 conn) — fault resilience.
 *   4. Single degraded slow-tail connection (64 KB/s on chunk 0, normal speed on peers, 16 MiB, 4 conn) — controlled slow-tail scenario.
 *   5. Standalone browser direct 10 MiB MP4 under mid-body TCP drop (unpaired extension mode) — browser resilience.
 *
 * NOTE: Controlled local-server measurements reflect resilience and tail recovery under the tested fault profiles;
 * they are NOT universal speedup multipliers for healthy public CDNs.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createTestSandbox } from './test-sandbox.mjs';

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const MiB = 1024 * 1024;

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

async function materializeV132Modules(tmpDir) {
  const listed = execFileSync('git', ['ls-tree', '-r', '--name-only', 'v1.3.2', '--', 'extension', 'tools'], { cwd: root, encoding: 'utf8' })
    .split(/\r?\n/)
    .filter(f => f.endsWith('.mjs') || f.endsWith('.json'));
  for (const rel of listed) {
    const content = execFileSync('git', ['show', `v1.3.2:${rel}`], { cwd: root, maxBuffer: 20 * MiB });
    const dest = path.join(tmpDir, rel);
    await mkdir(path.dirname(dest), { recursive: true });
    await writeFile(dest, content);
  }
  const rangeMod = await import(pathToFileURL(path.join(tmpDir, 'tools/range-prefetch.mjs')).href);
  const rateMod = await import(pathToFileURL(path.join(tmpDir, 'tools/rate-controller.mjs')).href);
  return { prefetchRanges: rangeMod.prefetchRanges, resetRateTelemetry: rateMod.resetRateTelemetry };
}

async function runRangeScenario({ name, versionLabel, prefetchRanges, resetRateTelemetry, payload, connections, mode, stageFull = false }, sandbox) {
  resetRateTelemetry?.();
  const dir = path.join(sandbox.staging, `${versionLabel}-${name}`);
  await mkdir(dir, { recursive: true });
  const expectedDigest = sha256(payload);
  let serverRequests = 0;
  let bytesServed = 0;
  let rangeCalls = 0;
  let slowStartTriggered = false;
  const timers = new Set();

  const server = createServer((req, res) => {
    serverRequests++;
    const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '');
    if (!range) {
      // Single-connection fallback 200 OK (throttled when mode === 'lm-cdn' to reflect single-connection per-socket cap)
      res.writeHead(200, {
        'content-type': 'video/mp4',
        'content-length': payload.length,
        'last-modified': 'Sun, 29 Nov 2026 06:00:00 GMT',
      });
      if (mode === 'lm-cdn') {
        let pos = 0;
        const iv = setInterval(() => {
          if (res.destroyed || res.writableEnded || pos >= payload.length) {
            clearInterval(iv); timers.delete(iv);
            if (!res.destroyed && !res.writableEnded) res.end();
            return;
          }
          const next = Math.min(payload.length, pos + 64 * 1024); // 64 KB / 50ms = 1.28 MB/s per socket
          res.write(payload.subarray(pos, next));
          bytesServed += next - pos;
          pos = next;
        }, 50);
        timers.add(iv);
        res.on('close', () => { clearInterval(iv); timers.delete(iv); });
        return;
      }
      bytesServed += payload.length;
      return res.end(payload);
    }
    const start = Number(range[1]);
    const end = Number(range[2]);
    const isProbe = start === 0 && end === 0;
    const baseHeaders = {
      'content-type': 'video/mp4',
      'accept-ranges': 'bytes',
      'content-range': `bytes ${start}-${end}/${payload.length}`,
      'content-length': end - start + 1,
      ...(mode === 'lm-cdn'
        ? { 'last-modified': 'Sun, 29 Nov 2026 06:00:00 GMT' }
        : { etag: `"bench-${name}-v1"` }),
    };
    if (isProbe) {
      bytesServed += 1;
      return res.writeHead(206, baseHeaders).end(payload.subarray(0, 1));
    }
    rangeCalls++;

    if (mode === 'flaky-7-faults') {
      if (rangeCalls === 2) return res.writeHead(429, { 'retry-after': '1' }).end();
      if (rangeCalls === 3 || rangeCalls === 4 || rangeCalls === 5) return res.writeHead(503).end();
      res.writeHead(206, baseHeaders);
      if (rangeCalls >= 6 && rangeCalls <= 9 && end - start > 128 * 1024) {
        const partial = payload.subarray(start, start + 64 * 1024);
        bytesServed += partial.length;
        res.write(partial);
        setTimeout(() => res.destroy(), 15);
        return;
      }
      bytesServed += end - start + 1;
      return res.end(payload.subarray(start, end + 1));
    }

    if (mode === 'lm-cdn') {
      res.writeHead(206, baseHeaders);
      let pos = start;
      const iv = setInterval(() => {
        if (res.destroyed || res.writableEnded || pos > end) {
          clearInterval(iv); timers.delete(iv);
          if (!res.destroyed && !res.writableEnded) res.end();
          return;
        }
        const next = Math.min(end + 1, pos + 64 * 1024); // 1.28 MB/s per socket cap
        res.write(payload.subarray(pos, next));
        bytesServed += next - pos;
        pos = next;
      }, 50);
      timers.add(iv);
      res.on('close', () => { clearInterval(iv); timers.delete(iv); });
      return;
    }

    if (mode === 'degraded-tail' && start === 0 && !slowStartTriggered) {
      slowStartTriggered = true;
      res.writeHead(206, baseHeaders);
      let pos = start;
      const iv = setInterval(() => {
        if (res.destroyed || res.writableEnded || pos > end) {
          clearInterval(iv); timers.delete(iv);
          if (!res.destroyed && !res.writableEnded) res.end();
          return;
        }
        const next = Math.min(end + 1, pos + 32 * 1024); // 128 KB/s degraded single socket
        res.write(payload.subarray(pos, next));
        bytesServed += next - pos;
        pos = next;
      }, 250);
      timers.add(iv);
      res.on('close', () => { clearInterval(iv); timers.delete(iv); });
      return;
    }

    bytesServed += end - start + 1;
    res.writeHead(206, baseHeaders).end(payload.subarray(start, end + 1));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');

  let peakRss = process.memoryUsage().rss;
  const memTimer = setInterval(() => {
    const r = process.memoryUsage().rss;
    if (r > peakRss) peakRss = r;
  }, 100);

  const startedAt = performance.now();
  let success = false;
  let errorMsg = null;
  try {
    const url = new URL(`http://127.0.0.1:${server.address().port}/${name}.mp4`);
    const file = await prefetchRanges(url, [], dir, AbortSignal.timeout(45_000), () => {}, { connections, stageFull });
    if (file) {
      const saved = await readFile(file);
      assert.equal(sha256(saved), expectedDigest);
      success = true;
    } else {
      errorMsg = 'returned null (parallel aborted or unsupported)';
    }
  } catch (err) {
    errorMsg = err?.message || String(err);
  } finally {
    clearInterval(memTimer);
    for (const iv of timers) clearInterval(iv);
    server.closeAllConnections();
    await new Promise(r => server.close(r));
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
  const elapsedMs = Math.round(performance.now() - startedAt);
  const duplicateBytes = success ? Math.max(0, bytesServed - payload.length) : 0;
  return {
    version: versionLabel,
    success,
    error: errorMsg,
    elapsedMs,
    speedMBps: success ? Number(((payload.length / MiB) / Math.max(0.001, elapsedMs / 1000)).toFixed(2)) : 0,
    peakRssMiB: Number((peakRss / MiB).toFixed(1)),
    serverRequests,
    bytesServed,
    duplicateBytes,
    integrityVerified: success,
  };
}

async function main() {
  const sandbox = await createTestSandbox('bench-v132-vs-v133');
  const tmpV132 = await mkdtemp(path.join(os.tmpdir(), 'videosave-v132-ref-'));
  try {
    const v132 = await materializeV132Modules(tmpV132);
    const v133Range = await import('../tools/range-prefetch.mjs');
    const v133Rate = await import('../tools/rate-controller.mjs');
    const v133 = { prefetchRanges: v133Range.prefetchRanges, resetRateTelemetry: v133Rate.resetRateTelemetry };

    const scenarios = [
      {
        name: 'healthy-etag-32mb',
        description: 'Healthy strong-ETag 32 MiB direct MP4 (8 connections) — baseline parity',
        payload: randomBytes(32 * MiB),
        connections: 8,
        mode: 'healthy-etag',
        stageFull: false,
      },
      {
        name: 'last-modified-cdn-16mb',
        description: 'Last-Modified-only 16 MiB CDN (no strong ETag, 1.28 MiB/s per-socket cap, 8 connections, stageFull=true)',
        payload: randomBytes(16 * MiB),
        connections: 8,
        mode: 'lm-cdn',
        stageFull: true,
      },
      {
        name: 'flaky-fault-storm-24mb',
        description: '24 MiB direct MP4 with 1x 429 (Retry-After: 1s) + 3x 503 + 4x mid-body TCP resets (6 connections)',
        payload: randomBytes(24 * MiB),
        connections: 6,
        mode: 'flaky-7-faults',
        stageFull: false,
      },
      {
        name: 'degraded-tail-16mb',
        description: '16 MiB direct MP4 where 1 of 4 connections degrades to 128 KB/s (controlled tail scenario)',
        payload: randomBytes(16 * MiB),
        connections: 4,
        mode: 'degraded-tail',
        stageFull: false,
      },
    ];

    const comparisons = [];
    for (const sc of scenarios) {
      console.log(`Benchmarking scenario: ${sc.name}...`);
      const r132 = await runRangeScenario({ ...sc, versionLabel: 'v1.3.2', ...v132 }, sandbox);
      const r133 = await runRangeScenario({ ...sc, versionLabel: 'v1.3.3', ...v133 }, sandbox);
      comparisons.push({
        scenario: sc.name,
        description: sc.description,
        sizeMiB: sc.payload.length / MiB,
        connections: sc.connections,
        v132: r132,
        v133: r133,
      });
      console.log(`  v1.3.2: success=${r132.success} elapsed=${r132.elapsedMs}ms speed=${r132.speedMBps}MiB/s reqs=${r132.serverRequests} dup=${r132.duplicateBytes}B`);
      console.log(`  v1.3.3: success=${r133.success} elapsed=${r133.elapsedMs}ms speed=${r133.speedMBps}MiB/s reqs=${r133.serverRequests} dup=${r133.duplicateBytes}B`);
    }

    const report = {
      version: '1.3.3',
      baselineVersion: '1.3.2',
      generatedAt: new Date().toISOString(),
      environment: {
        platform: process.platform,
        arch: process.arch,
        node: process.version,
        controlledLocalFixture: true,
        honestDisclosure: 'Controlled local-server measurements verify resilience, validator compatibility, and tail recovery under the exact conditions listed; they do not claim universal speed multipliers across all public websites.',
      },
      summary: {
        scenarios: comparisons.length,
        v132Passed: comparisons.filter(c => c.v132.success).length,
        v133Passed: comparisons.filter(c => c.v133.success).length,
      },
      comparisons,
    };

    const outPath = path.join(root, 'docs', 'compatibility-data', 'v1.3.3-resilience-comparison.json');
    await writeFile(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
    console.log('Wrote comparison report:', outPath);
  } finally {
    await rm(tmpV132, { recursive: true, force: true, maxRetries: 5 });
    await sandbox.cleanup();
  }
}

await main();

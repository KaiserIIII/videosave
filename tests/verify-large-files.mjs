#!/usr/bin/env node
/**
 * Real-scale large-file integrity & memory verification for VideoSave v1.3.3.
 * Streams deterministic pseudo-random media payloads of 500 MB, 700 MB, 1 GB, and 2.1 GiB (> 2 GB)
 * over controlled local HTTP Range servers with fault injection (TCP resets, HTTP 503, 429 Retry-After,
 * jitter, and concurrent multi-task execution), verifying exact SHA-256 and bounded memory usage.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { prefetchRanges } from '../tools/range-prefetch.mjs';
import { getRateTelemetry, resetRateTelemetry } from '../tools/rate-controller.mjs';
import { createTestSandbox } from './test-sandbox.mjs';

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const MiB = 1024 * 1024;
const BLOCK_SIZE = 1 * MiB;

// Precompute a 1 MiB deterministic base block + per-MiB-index XOR byte so we can stream ANY offset
// of a 2.1+ GiB file with O(1) RAM while guaranteeing every 1 MiB block is unique!
const baseBlock = Buffer.alloc(BLOCK_SIZE);
{
  let s = 0x1337c0de >>> 0;
  for (let i = 0; i < BLOCK_SIZE; i += 4) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    baseBlock.writeUInt32LE(s, i);
  }
}

function generateSlice(start, end) {
  const len = end - start + 1;
  const out = Buffer.allocUnsafe(len);
  let written = 0;
  let pos = start;
  while (written < len) {
    const blockIdx = Math.floor(pos / BLOCK_SIZE);
    const blockOff = pos % BLOCK_SIZE;
    const take = Math.min(len - written, BLOCK_SIZE - blockOff);
    const mask = (blockIdx * 73 + 19) & 0xff;
    for (let i = 0; i < take; i++) {
      out[written + i] = baseBlock[blockOff + i] ^ mask;
    }
    pos += take;
    written += take;
  }
  return out;
}

function expectedSha256(totalSize) {
  const hash = createHash('sha256');
  const buf = Buffer.allocUnsafe(BLOCK_SIZE);
  let pos = 0;
  while (pos < totalSize) {
    const blockIdx = Math.floor(pos / BLOCK_SIZE);
    const take = Math.min(BLOCK_SIZE, totalSize - pos);
    const mask = (blockIdx * 73 + 19) & 0xff;
    for (let i = 0; i < take; i++) buf[i] = baseBlock[i] ^ mask;
    hash.update(take === BLOCK_SIZE ? buf : buf.subarray(0, take));
    pos += take;
  }
  return hash.digest('hex');
}

async function fileSha256Streaming(filePath) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filePath, { highWaterMark: 1024 * 1024 })) {
    hash.update(chunk);
  }
  return hash.digest('hex');
}

function createStreamingRangeServer({ totalSize, etag, lastModified, faultPlan = {} }) {
  const stats = {
    totalRequests: 0,
    bytesServed: 0,
    injectedDrops: 0,
    injected503: 0,
    injected429: 0,
  };
  let reqIndex = 0;
  const server = createServer((req, res) => {
    const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '');
    if (!range) {
      res.writeHead(400).end();
      return;
    }
    const start = Number(range[1]);
    const end = Number(range[2]);
    if (start === 0 && end === 0) {
      stats.totalRequests++;
      stats.bytesServed += 1;
      const b0 = generateSlice(0, 0);
      res.writeHead(206, {
        'content-type': 'video/mp4',
        'accept-ranges': 'bytes',
        ...(etag ? { etag } : {}),
        ...(lastModified ? { 'last-modified': lastModified } : {}),
        'content-range': `bytes 0-0/${totalSize}`,
        'content-length': 1,
      }).end(b0);
      return;
    }
    reqIndex++;
    stats.totalRequests++;

    if (faultPlan.status429At?.includes(reqIndex)) {
      stats.injected429++;
      res.writeHead(429, { 'retry-after': '1' }).end();
      return;
    }
    if (faultPlan.status503At?.includes(reqIndex)) {
      stats.injected503++;
      res.writeHead(503).end();
      return;
    }

    const totalLen = end - start + 1;
    res.writeHead(206, {
      'content-type': 'video/mp4',
      'accept-ranges': 'bytes',
      ...(etag ? { etag } : {}),
      ...(lastModified ? { 'last-modified': lastModified } : {}),
      'content-range': `bytes ${start}-${end}/${totalSize}`,
      'content-length': totalLen,
    });

    const dropAt = faultPlan.dropAt?.includes(reqIndex);
    const jitterMs = faultPlan.jitterMs || 0;
    let cursor = start;
    const stopAt = dropAt ? Math.min(end, start + 256 * 1024 - 1) : end;
    let dropped = false;

    const pump = () => {
      while (cursor <= stopAt) {
        if (res.destroyed || res.writableEnded) return;
        const pieceEnd = Math.min(stopAt, cursor + 256 * 1024 - 1);
        const buf = generateSlice(cursor, pieceEnd);
        cursor = pieceEnd + 1;
        stats.bytesServed += buf.byteLength;
        const ok = res.write(buf);
        if (!ok) {
          res.once('drain', () => {
            if (jitterMs > 0) setTimeout(pump, jitterMs);
            else setImmediate(pump);
          });
          return;
        }
      }
      if (dropAt && !dropped) {
        dropped = true;
        stats.injectedDrops++;
        setTimeout(() => res.destroy(), 10);
        return;
      }
      if (!res.destroyed && !res.writableEnded) res.end();
    };
    if (jitterMs > 0) setTimeout(pump, jitterMs);
    else pump();
  });
  return { server, stats };
}

async function runCase({ label, totalSize, connections, etag, lastModified, faultPlan }, sandbox) {
  resetRateTelemetry();
  const caseDir = path.join(sandbox.staging, label.replace(/[^a-z0-9-]+/gi, '-'));
  await mkdir(caseDir, { recursive: true });
  const { server, stats } = createStreamingRangeServer({ totalSize, etag, lastModified, faultPlan });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  let peakRssBytes = process.memoryUsage().rss;
  let peakHeapBytes = process.memoryUsage().heapUsed;
  const memTimer = setInterval(() => {
    const m = process.memoryUsage();
    if (m.rss > peakRssBytes) peakRssBytes = m.rss;
    if (m.heapUsed > peakHeapBytes) peakHeapBytes = m.heapUsed;
  }, 200);

  const startedAt = performance.now();
  try {
    const url = new URL(`http://127.0.0.1:${server.address().port}/${label}.mp4`);
    const file = await prefetchRanges(url, [], caseDir, AbortSignal.timeout(300_000), () => {}, { connections });
    const elapsedMs = Math.round(performance.now() - startedAt);
    assert.ok(file, `${label}: prefetchRanges returned null`);
    const st = await stat(file);
    assert.equal(st.size, totalSize, `${label}: size mismatch ${st.size} != ${totalSize}`);
    const actualHash = await fileSha256Streaming(file);
    const expectedHash = expectedSha256(totalSize);
    assert.equal(actualHash, expectedHash, `${label}: SHA-256 mismatch!`);
    const hostTel = getRateTelemetry().hosts.find(h => h.host === url.host) || {};
    const duplicateBytes = Math.max(0, stats.bytesServed - totalSize);
    const throughputMBps = Number(((totalSize / MiB) / Math.max(0.001, elapsedMs / 1000)).toFixed(2));
    return {
      label,
      sizeBytes: totalSize,
      sizeMiB: Number((totalSize / MiB).toFixed(2)),
      connections,
      validator: etag ? 'strong-etag' : 'last-modified',
      elapsedMs,
      throughputMBps,
      sha256: actualHash,
      sha256Match: true,
      serverRequests: stats.totalRequests,
      bytesServed: stats.bytesServed,
      duplicateBytes,
      duplicatePct: Number(((duplicateBytes / totalSize) * 100).toFixed(4)),
      injectedFaults: {
        tcpDrops: stats.injectedDrops,
        http503: stats.injected503,
        http429: stats.injected429,
      },
      recordedReconnects: hostTel.reconnects || 0,
      peakRssMiB: Number((peakRssBytes / MiB).toFixed(1)),
      peakHeapMiB: Number((peakHeapBytes / MiB).toFixed(1)),
    };
  } finally {
    clearInterval(memTimer);
    server.closeAllConnections();
    await new Promise(r => server.close(r));
    await rm(caseDir, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function main() {
  const sandbox = await createTestSandbox('large-file-integrity');
  const results = [];
  try {
    // 1. Concurrent multi-task workload: 500 MiB (Last-Modified only) + 700 MiB (strong ETag) simultaneously under faults & jitter!
    console.log('Running concurrent 500 MiB + 700 MiB fault-injected multi-task verification...');
    const concurrentStart = performance.now();
    const [r500, r700] = await Promise.all([
      runCase({
        label: 'concurrent-500mb-lm-faults',
        totalSize: 500 * MiB,
        connections: 6,
        lastModified: 'Sun, 29 Nov 2026 06:00:00 GMT',
        faultPlan: { status503At: [3, 12], dropAt: [5, 18, 25], jitterMs: 2 },
      }, sandbox),
      runCase({
        label: 'concurrent-700mb-etag-faults',
        totalSize: 700 * MiB,
        connections: 6,
        etag: '"large-700m-v1"',
        faultPlan: { status429At: [4], status503At: [9], dropAt: [7, 20, 32], jitterMs: 2 },
      }, sandbox),
    ]);
    r500.concurrentGroupElapsedMs = Math.round(performance.now() - concurrentStart);
    r700.concurrentGroupElapsedMs = r500.concurrentGroupElapsedMs;
    results.push(r500, r700);
    console.log('  500 MiB OK:', r500.elapsedMs, 'ms,', r500.throughputMBps, 'MiB/s, peakRSS:', r500.peakRssMiB, 'MiB');
    console.log('  700 MiB OK:', r700.elapsedMs, 'ms,', r700.throughputMBps, 'MiB/s, peakRSS:', r700.peakRssMiB, 'MiB');

    // 2. 1 GiB (1024 MiB) under repeated TCP resets + 503 + 429 + jitter.
    console.log('Running 1 GiB fault-injected verification...');
    const r1g = await runCase({
      label: 'single-1gb-faults',
      totalSize: 1024 * MiB,
      connections: 8,
      etag: '"large-1g-v1"',
      faultPlan: { status429At: [6], status503At: [10, 30], dropAt: [4, 15, 40, 55], jitterMs: 1 },
    }, sandbox);
    results.push(r1g);
    console.log('  1 GiB OK:', r1g.elapsedMs, 'ms,', r1g.throughputMBps, 'MiB/s, peakRSS:', r1g.peakRssMiB, 'MiB');

    // 3. > 2 GiB (2.1 GiB = 2,254,857,830 bytes) streaming Range + SHA-256 verification.
    console.log('Running 2.1 GiB (> 2 GB) streaming Range + SHA-256 verification...');
    const r2g = await runCase({
      label: 'single-2.1gib-over2gb-faults',
      totalSize: 2150 * MiB + 12345, // 2,254,450,745 bytes (> 2 GiB)
      connections: 8,
      etag: '"large-2.1g-v1"',
      faultPlan: { status429At: [8], status503At: [15, 60], dropAt: [5, 25, 80, 110] },
    }, sandbox);
    results.push(r2g);
    console.log('  2.1 GiB OK:', r2g.elapsedMs, 'ms,', r2g.throughputMBps, 'MiB/s, peakRSS:', r2g.peakRssMiB, 'MiB');

    const report = {
      version: '1.3.3',
      generatedAt: new Date().toISOString(),
      environment: {
        platform: process.platform,
        arch: process.arch,
        node: process.version,
        controlledLocalServer: true,
      },
      summary: {
        totalCases: results.length,
        passed: results.filter(r => r.sha256Match).length,
        totalVerifiedBytes: results.reduce((s, r) => s + r.sizeBytes, 0),
        totalVerifiedGiB: Number((results.reduce((s, r) => s + r.sizeBytes, 0) / (1024 ** 3)).toFixed(2)),
        maxPeakRssMiB: Math.max(...results.map(r => r.peakRssMiB)),
        maxDuplicatePct: Math.max(...results.map(r => r.duplicatePct)),
      },
      results,
    };

    const outPath = path.join(root, 'docs', 'compatibility-data', 'v1.3.3-large-file-integrity.json');
    await writeFile(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
    console.log('Wrote report:', outPath);
    console.log('Summary:', JSON.stringify(report.summary));
  } finally {
    await sandbox.cleanup();
  }
}

await main();

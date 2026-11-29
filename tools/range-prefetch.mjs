import { createWriteStream } from 'node:fs';
import { createHash } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { lstat, mkdir, open, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { classify, isPlaylist } from '../extension/media.mjs';
import { ApiError } from './media-source.mjs';
import { createRequestContext } from './request-context.mjs';
import { inspectMediaFile } from './media-inspector.mjs';
import {
  checkHostBackoff, computeBackoffMs, isHostRecentlyThrottled, paceBandwidth, parseRetryAfterSeconds,
  recordHostEvent, recordHostFailure, recordHostSuccess, recordHostThrottle, recommendedConcurrencyForHost,
} from './rate-controller.mjs';

const MiB = 1024 * 1024;
const minimumParallelSize = 8 * MiB;
const maxConnections = 8;
const minSplitRemaining = 1 * MiB;
const splitTriggerMs = 1500;
const slowSocketIdleMs = 12_000;
const maxNoProgressRetries = 8;
const maxTotalChunkReconnects = 24;
const strongEtag = /^"[\x21\x23-\x7e\x80-\xff]*"$/;
const transientStatuses = new Set([408, 429, 500, 502, 503, 504]);
const accessDeniedStatuses = new Set([401, 402, 403, 407, 410, 451]);
const redirects = new Set([301, 302, 303, 307, 308]);

function isValidHttpDate(value) {
  return Boolean(value && typeof value === 'string' && Number.isFinite(Date.parse(value.trim())));
}

function buildStrictValidator(rawEtag, rawLastModified) {
  const hasStrongEtag = Boolean(rawEtag && strongEtag.test(rawEtag));
  const lastModified = isValidHttpDate(rawLastModified) ? rawLastModified.trim() : null;
  // Require a strong ETag or a valid Last-Modified HTTP-date; never parallelize or resume by size alone.
  if (!hasStrongEtag && !lastModified) return null;
  return {
    etag: hasStrongEtag ? rawEtag : null,
    lastModified,
    ifRange: hasStrongEtag ? rawEtag : lastModified,
    key: hasStrongEtag
      ? `etag:${rawEtag}${lastModified ? `|lm:${lastModified}` : ''}`
      : `lm:${lastModified}`,
    observedEtag: hasStrongEtag ? rawEtag : null,
  };
}

function hasEnvProxy() {
  return Boolean(process.env.HTTP_PROXY || process.env.HTTPS_PROXY || process.env.http_proxy || process.env.https_proxy);
}

function enforceExactResponse(response) {
  if (redirects.has(response.status)) {
    response.body.destroy();
    throw new ApiError('MCP_MEDIA_REDIRECT','The approved media URL redirected. Open the destination in the browser and request approval again.',403);
  }
  if ([401,402,403,429,451].includes(response.status) || response.headers.get('cf-mitigated') === 'challenge') {
    response.body.destroy();
    throw new ApiError('MCP_MEDIA_ACCESS_RESTRICTED','The media server denied this request. Confirm access in the browser.',403);
  }
}

function requestFile(url, headers, signal, { freshSocket = false } = {}) {
  const client = url.protocol === 'https:' ? https : http;
  // Preserve Node's globalAgent (keep-alive + NODE_USE_ENV_PROXY/setGlobalProxyFromEnv);
  // force a brand-new TCP connection on retries via Connection: close (and agent: false when direct).
  const reqHeaders = freshSocket ? { ...headers, connection: 'close' } : headers;
  const options = { headers: reqHeaders, signal, ...(freshSocket && !hasEnvProxy() ? { agent: false } : {}) };
  return new Promise((resolve, reject) => {
    const request = client.get(url, options, body => {
      // A response can fail before the caller starts consuming the stream.
      body.on('error', () => {});
      resolve({ status: body.statusCode, headers: new Headers(body.headers), body });
    });
    request.once('error', reject);
  });
}

function validRange(response, start, end, size, validator) {
  const encoding = response.headers.get('content-encoding');
  const length = response.headers.get('content-length');
  if (response.status !== 206 || !response.body || (encoding && encoding !== 'identity')) return false;
  if (response.headers.get('content-range') !== `bytes ${start}-${end}/${size}`) return false;
  if (length !== null && length !== String(end - start + 1)) return false;
  if (!validator) return false;
  const respEtag = response.headers.get('etag');
  const respLm = response.headers.get('last-modified')?.trim() || null;
  if (validator.etag) {
    if (respEtag !== validator.etag) return false;
    if (validator.lastModified && respLm && respLm !== validator.lastModified) return false;
    return true;
  }
  if (validator.lastModified) {
    // When Last-Modified is the sole validator, it MUST remain present and identical on every chunk.
    if (!respLm || respLm !== validator.lastModified) return false;
    if (respEtag && strongEtag.test(respEtag)) {
      if (validator.observedEtag && respEtag !== validator.observedEtag) return false;
      validator.observedEtag = respEtag;
    }
    return true;
  }
  return false;
}

async function rangeSliceSha256(filePath, offset, length) {
  const handle = await open(filePath, 'r');
  try {
    const hash = createHash('sha256');
    const buf = Buffer.alloc(Math.min(262_144, length));
    let pos = offset;
    let remaining = length;
    while (remaining > 0) {
      const { bytesRead } = await handle.read(buf, 0, Math.min(buf.length, remaining), pos);
      if (!bytesRead) throw new Error('Truncated range checkpoint');
      hash.update(buf.subarray(0, bytesRead));
      pos += bytesRead;
      remaining -= bytesRead;
    }
    return hash.digest('hex');
  } finally {
    await handle.close();
  }
}

async function rangeCheckpoint(root, target, size, etag, chunkSize) {
  const identity = createHash('sha256').update(JSON.stringify([target.origin + target.pathname, size, etag, chunkSize])).digest('hex');
  const directory = path.join(root, 'ranges-' + identity);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (!(await lstat(directory)).isDirectory()) throw new Error('Invalid range checkpoint directory');
  const file = path.join(directory, 'source.bin');
  const saved = await lstat(file).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  const entries = await readdir(directory, { withFileTypes: true });
  const markers = entries.filter(entry => entry.isFile() && /^complete-\d+$/.test(entry.name));
  const completed = new Set();
  let corrupted = 0;
  if (saved?.isFile() && saved.size === size) {
    for (const { name } of markers) {
      const offset = Number(name.slice('complete-'.length));
      if (offset < size && offset % chunkSize === 0) {
        const markerPath = path.join(directory, name);
        const expected = await readFile(markerPath, 'utf8').catch(() => '');
        const sliceLen = Math.min(size - offset, chunkSize);
        if (expected && /^[0-9a-f]{64}$/.test(expected.trim())) {
          const actual = await rangeSliceSha256(file, offset, sliceLen).catch(() => null);
          if (actual === expected.trim()) completed.add(offset);
          else {
            corrupted++;
            await rm(markerPath, { force: true });
          }
        } else {
          completed.add(offset);
        }
      }
    }
  } else {
    if (saved && !saved.isFile()) throw new Error('Invalid range checkpoint file');
    await Promise.all(markers.map(({ name }) => rm(path.join(directory, name), { force: true })));
    const output = await open(file, saved ? 'r+' : 'wx', 0o600);
    try { await output.truncate(size); }
    finally { await output.close(); }
  }
  return {
    file,
    directory,
    completed,
    corrupted,
    commit: async offset => {
      const sliceLen = Math.min(size - offset, chunkSize);
      const digest = await rangeSliceSha256(file, offset, sliceLen);
      await writeFile(path.join(directory, 'complete-' + offset), digest, { flag: 'wx', mode: 0o600 });
    },
  };
}

export async function prefetchRanges(source, cookies, staging, signal, onProgress, {
  connections = maxConnections, stageFull = false, expectedSize, onKind, recovery, headers: mediaHeaders,
  exactSource = false, cookiesFor, transport, requestContext,
} = {}) {
  if (expectedSize !== undefined && expectedSize < minimumParallelSize) return null;
  const request = transport?.request ?? requestFile;
  const ctx = requestContext ?? createRequestContext({
    origin: source.origin,
    headers: mediaHeaders,
    cookies,
    cookiesFor,
    restrictedOrigin: exactSource,
    transport,
  });
  const headersFor = (url, range) => ctx.headersFor(url, { phase: range ? 'byte-range' : 'direct', range });
  const probe = new AbortController();
  const probeSignal = AbortSignal.any([signal, probe.signal]);
  let deadline = setTimeout(() => probe.abort(), 2000);
  const file = path.join(staging, 'source.bin');
  let created = false;
  try {
    let target = source;
    let response;
    for (let hop = 0; hop <= 4; hop++) {
      response = await request(target,{...headersFor(target),range:'bytes=0-0'},probeSignal);
      target = response.url ?? target;
      if (exactSource) enforceExactResponse(response);
      if (!redirects.has(response.status)) break;
      response.body.destroy();
      const location = response.headers.get('location');
      const next = location && URL.parse(location, target);
      if (!next || !/^https?:$/.test(next.protocol) || next.username || next.password || hop === 4) return null;
      target = next;
    }
    const kind = classify(target, response.headers.get('content-type') || '');
    if (isPlaylist(kind)) {
      onKind?.(kind);
      response.body.destroy();
      return null;
    }
    const size = Number(/^bytes 0-0\/(\d+)$/.exec(response.headers.get('content-range'))?.[1]);
    const rawEtag = response.headers.get('etag');
    const lastModified = response.headers.get('last-modified');
    const validator = buildStrictValidator(rawEtag, lastModified);
    if (expectedSize !== undefined && size !== expectedSize) {
      response.body.destroy();
      return null;
    }
    const canParallel = Boolean(validator) && Number.isSafeInteger(size) && size >= minimumParallelSize &&
      validRange(response, 0, 0, size, validator);
    if (!canParallel) {
      if (stageFull && response.status === 206 && Number.isSafeInteger(size) && size > 0) {
        response.body.destroy();
        response = await request(target,headersFor(target),probeSignal);
        if (exactSource) enforceExactResponse(response);
      }
      const accessErr = !exactSource && ctx.accessError(response.status, response.headers, 'direct');
      if (accessErr && [401, 402, 403, 410, 451].includes(response.status)) {
        response.body.destroy();
        throw accessErr;
      }
      const encoding = response.headers.get('content-encoding');
      if (!stageFull || response.status !== 200 || !response.body || encoding && encoding !== 'identity') {
        response.body.destroy();
        return null;
      }
      clearTimeout(deadline);
      deadline = setTimeout(() => probe.abort(), 15000);
      const declared = Number(response.headers.get('content-length'));
      const length = Number.isSafeInteger(declared) && declared > 0 ? declared : null;
      let bytes = 0;
      const output = await open(file, 'wx');
      created = true;
      await output.close();
      await pipeline(response.body, async function* (chunks) {
        for await (const chunk of chunks) {
          deadline.refresh();
          bytes += chunk.byteLength;
          onProgress(length ? bytes / length : null, bytes, length);
          yield chunk;
        }
      }, createWriteStream(file, {flags:'r+'}), {signal:probeSignal});
      if (!bytes || (length && length !== bytes)) throw new Error('Incomplete media response');
      const inspected = await inspectMediaFile(file);
      if (inspected.rejected && ['html-error-page', 'json-error-response', 'image-payload', 'drm-isobmff'].includes(inspected.reason)) {
        throw inspected.errorCode === 'DRM'
          ? new ApiError('DRM', '媒体响应包含受 DRM 保护的内容', 422)
          : new ApiError('INVALID_MEDIA_CONTENT', `响应内容不是有效媒体（${inspected.reason}）`, 422, { detectedKind: inspected.kind, reason: inspected.reason });
      }
      return file;
    }
    // Drain the one-byte probe so its connection can serve a later range.
    let probeBytes = 0;
    for await (const chunk of response.body) {
      probeBytes += chunk.byteLength;
      if (probeBytes > 1) throw new Error('Invalid range probe');
    }
    if (probeBytes !== 1) return null;
    clearTimeout(deadline);
    // Give fast workers more ranges to pick up when a shared or congested CDN delivers one slowly.
    const effectiveConnections = Math.max(1, Math.min(12, recommendedConcurrencyForHost(target.host, connections)));
    const rangeLimit = (expectedSize === undefined ? 16 : 4) * MiB;
    const chunkCount = Math.max(effectiveConnections, Math.ceil(size / rangeLimit));
    const chunkSize = Math.ceil(size / chunkCount);
    const checkpoint = recovery && (validator.etag || validator.lastModified)
      ? await rangeCheckpoint(recovery, target, size, validator.key, chunkSize)
      : null;
    const destination = checkpoint?.file ?? file;
    if (!checkpoint) {
      const output = await open(file, 'wx');
      created = true;
      try { await output.truncate(size); }
      finally { await output.close(); }
    }
    const controller = new AbortController();
    const transferSignal = AbortSignal.any([signal, controller.signal]);
    const pendingTasks = [];
    for (let pos = 0; pos < size; pos += chunkSize) {
      if (checkpoint?.completed.has(pos)) continue;
      pendingTasks.push({
        start: pos,
        end: Math.min(size, pos + chunkSize) - 1,
        checkpointStart: pos,
        splitFrom: null,
      });
    }
    // Track how many sub-slices remain before a checkpoint block can be committed safely.
    const blockRemaining = new Map();
    for (const task of pendingTasks) blockRemaining.set(task.checkpointStart, 1);
    const activeTasks = new Set();
    let received = 0;
    let savedBytes = 0;
    let completedChunks = checkpoint?.completed.size ?? 0;
    const restoredChunks = completedChunks;
    const corruptedChunks = checkpoint?.corrupted ?? 0;
    if (checkpoint?.completed.size) {
      for (const start of checkpoint.completed) {
        const sliceLen = Math.min(size - start, chunkSize);
        received += sliceLen;
        savedBytes += sliceLen;
      }
      onProgress(received / size, received, size, {
        completed: completedChunks,
        total: chunkCount,
        missing: chunkCount - completedChunks,
        corrupted: corruptedChunks,
        restored: restoredChunks,
        duplicateBytes: 0,
        savedBytes,
      });
    }
    const completedRates = [];
    function medianPeerThroughput(exclude) {
      const now = performance.now();
      const rates = [...completedRates];
      for (const t of activeTasks) {
        if (t === exclude) continue;
        const dt = now - t.startedAt;
        if (dt >= 500 && t.bytesInTask > 0) rates.push((t.bytesInTask * 1000) / dt);
      }
      if (!rates.length) return 0;
      rates.sort((a, b) => a - b);
      return rates[Math.floor(rates.length / 2)];
    }
    const idleWaiters = new Set();
    function wakeIdleWorkers() {
      for (const wake of idleWaiters) wake();
      idleWaiters.clear();
    }
    async function waitForTailCheck(ms) {
      await new Promise((resolve, reject) => {
        const onAbort = () => { cleanup(); reject(transferSignal.reason); };
        const timer = setTimeout(() => { cleanup(); resolve(); }, ms);
        const wake = () => { cleanup(); resolve(); };
        function cleanup() {
          clearTimeout(timer);
          idleWaiters.delete(wake);
          transferSignal.removeEventListener('abort', onAbort);
        }
        idleWaiters.add(wake);
        transferSignal.addEventListener('abort', onAbort, { once: true });
      });
    }
    function stealTailTask() {
      // Strictly respect server throttling: never split ranges to amplify load while throttled.
      if (isHostRecentlyThrottled(target.host)) return null;
      const now = performance.now();
      const medianRate = medianPeerThroughput(null);
      let victim = null;
      let bestRemaining = 0;
      for (const t of activeTasks) {
        const remaining = t.end - t.position + 1;
        if (remaining < minSplitRemaining * 2) continue;
        const ageMs = now - t.startedAt;
        const idleMs = now - t.lastDataAt;
        const rate = ageMs > 0 ? (t.bytesInTask * 1000) / ageMs : 0;
        const etaMs = rate > 0 ? (remaining * 1000) / rate : Infinity;
        // Split only on genuine stall (>= 2.5s idle) or when sibling chunks proved fast network (>= 256 KB/s)
        // while this socket is lagging far behind. Avoid needless splits on uniformly low-bandwidth networks.
        const lagging = idleMs >= 2500 ||
          (ageMs >= splitTriggerMs && medianRate >= 256 * 1024 && rate < medianRate * 0.35 && etaMs >= 4000);
        if (lagging && remaining > bestRemaining) {
          victim = t;
          bestRemaining = remaining;
        }
      }
      if (!victim) return null;
      const splitPoint = victim.position + Math.floor((victim.end - victim.position + 1) / 2);
      if (splitPoint <= victim.position || splitPoint > victim.end) return null;
      const stolenEnd = victim.end;
      victim.end = splitPoint - 1;
      // Nudge victim's current stream if it has already overshot or will close cleanly once hitting new end.
      blockRemaining.set(victim.checkpointStart, (blockRemaining.get(victim.checkpointStart) ?? 1) + 1);
      recordHostEvent(target.host, 'split');
      return {
        start: splitPoint,
        end: stolenEnd,
        checkpointStart: victim.checkpointStart,
        splitFrom: victim.start,
      };
    }
    const worker = async () => {
      let writer;
      try {
        writer = await open(destination, 'r+');
        while (true) {
          transferSignal.throwIfAborted();
          let task = pendingTasks.shift() ?? stealTailTask();
          while (!task) {
            const splittable = [...activeTasks].some(t => (t.end - t.position + 1) >= minSplitRemaining * 2);
            if (!splittable) break;
            await waitForTailCheck(250);
            transferSignal.throwIfAborted();
            task = pendingTasks.shift() ?? stealTailTask();
          }
          if (!task) break;
          task.position = task.start;
          task.startedAt = performance.now();
          task.lastDataAt = task.startedAt;
          task.bytesInTask = 0;
          activeTasks.add(task);
          try {
            let noProgressAttempts = 0;
            let totalReconnects = 0;
            let useFreshSocket = false;
            while (task.position <= task.end) {
              transferSignal.throwIfAborted();
              const hostWait = checkHostBackoff(target.host);
              if (hostWait > 0) {
                await sleep(Math.min(hostWait * 1000, 10_000), undefined, { signal: transferSignal });
              }
              if (noProgressAttempts > maxNoProgressRetries || totalReconnects > maxTotalChunkReconnects) {
                throw new Error('Range download interrupted');
              }
              if (noProgressAttempts > 0 || totalReconnects > 0) {
                const delayMs = noProgressAttempts > 0
                  ? computeBackoffMs(noProgressAttempts - 1, { baseMs: 220, maxMs: 9000 })
                  : 120;
                await sleep(delayMs, undefined, { signal: transferSignal });
              }
              const beforePosition = task.position;
              const reqStarted = performance.now();
              const stalled = new AbortController();
              const timeout = setTimeout(() => stalled.abort(), slowSocketIdleMs);
              const rangeSignal = AbortSignal.any([transferSignal, stalled.signal]);
              let part;
              try {
                const reqHeaders = {
                  ...headersFor(target),
                  range: `bytes=${task.position}-${task.end}`,
                  ...(validator.ifRange ? { 'if-range': validator.ifRange } : {}),
                };
                part = await request(target, reqHeaders, rangeSignal, { freshSocket: useFreshSocket })
                  .catch(error => {
                    transferSignal.throwIfAborted();
                    if (exactSource && error instanceof ApiError) throw error;
                    return null;
                  });
                transferSignal.throwIfAborted();
                if (!part) {
                  noProgressAttempts++;
                  totalReconnects++;
                  useFreshSocket = true;
                  recordHostFailure(target.host);
                  recordHostEvent(target.host, 'reconnect');
                  continue;
                }
                if (exactSource) enforceExactResponse(part);
                if (part.headers.get('cf-mitigated') === 'challenge' || accessDeniedStatuses.has(part.status)) {
                  const accessErr = ctx.accessError(part.status, part.headers, 'byte-range');
                  throw accessErr || new ApiError('MEDIA_ACCESS_RESTRICTED', `媒体服务器拒绝访问（HTTP ${part.status}）`, part.status);
                }
                if (part.status === 429) {
                  const waitSec = parseRetryAfterSeconds(part.headers.get('retry-after'), 4);
                  recordHostThrottle(target.host, waitSec);
                  noProgressAttempts++;
                  totalReconnects++;
                  useFreshSocket = true;
                  recordHostEvent(target.host, 'reconnect');
                  continue;
                }
                if (!validRange(part, task.position, task.end, size, validator)) {
                  if (transientStatuses.has(part.status)) {
                    noProgressAttempts++;
                    totalReconnects++;
                    useFreshSocket = true;
                    recordHostFailure(target.host);
                    recordHostEvent(target.host, 'reconnect');
                    continue;
                  }
                  if (checkpoint?.directory) {
                    // Wipe stale checkpoint immediately on resource version change (200/416/validator change)
                    // so bytes from two different resource versions can never be mixed.
                    await rm(checkpoint.directory, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
                  }
                  throw new Error('Unexpected range response');
                }
                const expectedEndAtRequest = task.end;
                const chunks = part.body[Symbol.asyncIterator]();
                let slowCheckAt = performance.now();
                let slowCheckBytes = task.bytesInTask;
                while (task.position <= task.end) {
                  const result = await chunks.next().catch(() => null);
                  if (!result && task.position > task.end) break;
                  if (!result || result.done) break;
                  timeout.refresh();
                  const chunk = result.value;
                  const maxWritable = task.end - task.position + 1;
                  if (maxWritable <= 0) break;
                  // Respect original request end for strict overrun detection when not narrowed by work-stealing.
                  if (task.position + chunk.byteLength > expectedEndAtRequest + 1) {
                    throw new Error('Range exceeded its declared size');
                  }
                  const slice = chunk.byteLength > maxWritable ? chunk.subarray(0, maxWritable) : chunk;
                  const { bytesWritten } = await writer.write(slice, 0, slice.byteLength, task.position);
                  if (bytesWritten !== slice.byteLength) throw new Error('Could not write the complete range');
                  task.position += bytesWritten;
                  task.bytesInTask += bytesWritten;
                  task.lastDataAt = performance.now();
                  received += bytesWritten;
                  onProgress(received / size, received, size, {
                    completed: completedChunks,
                    total: chunkCount,
                    missing: Math.max(0, chunkCount - completedChunks),
                    corrupted: corruptedChunks,
                    restored: restoredChunks,
                    duplicateBytes: 0,
                    savedBytes,
                  });
                  await paceBandwidth(bytesWritten, transferSignal);
                  // Peer-relative degraded-route eviction: only evict a slow socket when sibling chunks on this
                  // transfer proved a fast network (>= 256 KB/s) and host is not throttled. Never thrash steady low-bandwidth links.
                  const now = performance.now();
                  if (now - slowCheckAt >= 4000 && (task.end - task.position + 1) >= 512 * 1024 && !isHostRecentlyThrottled(target.host)) {
                    const localRate = ((task.bytesInTask - slowCheckBytes) * 1000) / (now - slowCheckAt);
                    const peerMedian = medianPeerThroughput(task);
                    slowCheckAt = now;
                    slowCheckBytes = task.bytesInTask;
                    if (peerMedian >= 256 * 1024 && localRate < Math.min(96 * 1024, peerMedian * 0.15)) {
                      useFreshSocket = true;
                      recordHostEvent(target.host, 'reconnect');
                      break;
                    }
                  }
                }
                if (task.position > beforePosition) {
                  const progressed = task.position - beforePosition;
                  noProgressAttempts = 0;
                  if (task.position <= task.end) {
                    totalReconnects++;
                    useFreshSocket = true;
                    recordHostEvent(target.host, 'reconnect');
                  } else {
                    const durationMs = Math.max(1, performance.now() - reqStarted);
                    completedRates.push((progressed * 1000) / durationMs);
                    if (completedRates.length > 32) completedRates.shift();
                    recordHostSuccess(target.host, {
                      bytes: progressed,
                      durationMs,
                    });
                  }
                } else if (task.position <= task.end) {
                  transferSignal.throwIfAborted();
                  noProgressAttempts++;
                  totalReconnects++;
                  useFreshSocket = true;
                  recordHostFailure(target.host);
                  recordHostEvent(target.host, 'reconnect');
                }
              } finally {
                clearTimeout(timeout);
                part?.body.destroy();
              }
            }
          } finally {
            activeTasks.delete(task);
            wakeIdleWorkers();
          }
          // Commit checkpoint block only once all sub-slices of that block finish cleanly.
          const leftInBlock = (blockRemaining.get(task.checkpointStart) ?? 1) - 1;
          blockRemaining.set(task.checkpointStart, leftInBlock);
          if (leftInBlock <= 0) {
            await checkpoint?.commit(task.checkpointStart);
            completedChunks++;
          }
        }
      } catch (error) {
        controller.abort(error);
        throw error;
      } finally {
        await writer?.close();
      }
    };
    const results = await Promise.allSettled(Array.from({ length: effectiveConnections }, worker));
    transferSignal.throwIfAborted();
    for (const result of results) if (result.status === 'rejected') throw result.reason;
    return destination;
  } catch (error) {
    if (created) await rm(file, {force:true, maxRetries:5});
    signal.throwIfAborted();
    if (error.code === 'ENOSPC') throw new ApiError('NO_SPACE', 'The output volume has run out of space', 507);
    if (error instanceof ApiError && (exactSource || ['DRM', 'INVALID_MEDIA_CONTENT', 'MEDIA_ACCESS_RESTRICTED', 'STREAM_EXPIRED', 'NO_SPACE'].includes(error.code))) {
      throw error;
    }
    return null;
  } finally {
    clearTimeout(deadline);
    probe.abort();
  }
}

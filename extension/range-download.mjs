import { canSaveHls, hlsStorage, storageFileUrl } from './hls-download.mjs';

export const canSaveRange = canSaveHls;

const MiB = 1024 * 1024;
const MIN_PARALLEL_BYTES = 8 * MiB;
const MAX_OPFS_BYTES = 2048 * MiB;
const DEFAULT_CHUNK_BYTES = 4 * MiB;
const IDLE_TIMEOUT_MS = 10_000;
const CONNECT_TIMEOUT_MS = 12_000;
const MAX_NO_PROGRESS_RETRIES = 8;
const MAX_TOTAL_RECONNECTS = 24;
const TRANSIENT_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const ACCESS_DENIED_STATUSES = new Set([401, 402, 403, 407, 410, 451]);
const STRONG_ETAG = /^"[\x21\x23-\x7e\x80-\xff]*"$/;
const DIRECT_MEDIA_KINDS = new Set(['mp4', 'webm', 'mkv', 'mov', 'm4v', 'ogv', 'avi', 'ts', 'mp3', 'm4a', 'ogg', 'wav', 'flac']);

const pending = new Map();
// Shared per-host Retry-After backoff barrier respected by every worker on that origin.
const hostBackoffUntil = new Map();

export function isDirectRangeKind(kind) {
  return DIRECT_MEDIA_KINDS.has(kind);
}

const chunkName = index => 'chunk-' + String(index).padStart(8, '0');
const chunkHashName = index => chunkName(index) + '.sha256';

function hostOf(urlString) {
  try { return new URL(urlString).host.toLowerCase(); }
  catch { return ''; }
}

function recordHostBackoff(host, waitMs) {
  if (!host || !Number.isFinite(waitMs) || waitMs <= 0) return;
  const until = Date.now() + waitMs;
  if (!hostBackoffUntil.has(host) && hostBackoffUntil.size >= 128) {
    hostBackoffUntil.delete(hostBackoffUntil.keys().next().value);
  }
  hostBackoffUntil.set(host, Math.max(hostBackoffUntil.get(host) || 0, until));
}

async function waitHostBackoff(host, signal) {
  if (!host) return;
  while (true) {
    signal.throwIfAborted();
    const until = hostBackoffUntil.get(host) || 0;
    const remaining = until - Date.now();
    if (remaining <= 0) return;
    await sleepAbortable(Math.min(remaining, 1000), signal);
  }
}

function sleepAbortable(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function jitterBackoffMs(attempt, baseMs = 300, maxMs = 10_000) {
  const exp = Math.min(maxMs, baseMs * (2 ** Math.min(attempt, 7)));
  return Math.max(100, Math.round(exp * (0.5 + Math.random() * 0.5)));
}

function parseRetryAfterMs(value, fallbackMs = 3500) {
  if (!value) return fallbackMs;
  const raw = String(value).trim();
  if (/^\d+$/.test(raw)) return Math.min(60_000, Math.max(500, Number.parseInt(raw, 10) * 1000));
  const ts = Date.parse(raw);
  if (Number.isFinite(ts)) return Math.min(60_000, Math.max(500, ts - Date.now()));
  return fallbackMs;
}

async function waitWhileOffline(signal) {
  if (typeof navigator === 'undefined' || navigator.onLine !== false) return;
  const deadline = Date.now() + 60_000;
  while (navigator.onLine === false && Date.now() < deadline) {
    signal.throwIfAborted();
    await new Promise(resolve => {
      const done = () => {
        clearTimeout(timer);
        if (typeof globalThis.removeEventListener === 'function') globalThis.removeEventListener('online', done);
        signal.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, 500);
      if (typeof globalThis.addEventListener === 'function') globalThis.addEventListener('online', done, { once: true });
      signal.addEventListener('abort', done, { once: true });
    });
  }
  signal.throwIfAborted();
}

async function sha256Hex(blobOrBuffer) {
  const buf = blobOrBuffer instanceof ArrayBuffer
    ? blobOrBuffer
    : ArrayBuffer.isView(blobOrBuffer)
      ? blobOrBuffer.buffer.slice(blobOrBuffer.byteOffset, blobOrBuffer.byteOffset + blobOrBuffer.byteLength)
      : await blobOrBuffer.arrayBuffer();
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

async function readPart(directory, name) {
  try {
    return await (await directory.getFileHandle(name)).getFile();
  } catch (error) {
    if (error.name !== 'NotFoundError') throw error;
    return null;
  }
}

async function removePart(directory, name) {
  await directory.removeEntry(name).catch(() => {});
}

async function writePart(directory, name, blob, signal) {
  signal.throwIfAborted();
  const handle = await directory.getFileHandle(name, { create: true });
  const writer = await handle.createWritable();
  try {
    signal.throwIfAborted();
    await writer.write(blob);
    signal.throwIfAborted();
    await writer.close();
  } catch (error) {
    await writer.abort().catch(() => {});
    if (error?.name === 'QuotaExceededError') {
      throw Object.assign(new Error('磁盘空间不足，无法继续保存'), { permanent: true, noSpace: true, cause: error });
    }
    throw error;
  }
}

async function hasStorageBudget(size) {
  if (!navigator.storage?.estimate) return true;
  try {
    const { quota, usage } = await navigator.storage.estimate();
    if (!Number.isFinite(quota) || !Number.isFinite(usage)) return true;
    const free = quota - usage;
    return free >= size * 1.35 + 64 * MiB;
  } catch {
    return true;
  }
}

function isValidHttpDate(value) {
  if (!value || typeof value !== 'string') return false;
  return Number.isFinite(Date.parse(value.trim()));
}

function buildStrictValidator(rawEtag, rawLastModified) {
  const hasStrongEtag = Boolean(rawEtag && STRONG_ETAG.test(rawEtag));
  const lastModified = isValidHttpDate(rawLastModified) ? rawLastModified.trim() : null;
  // Require a real RFC 9110 strong ETag or valid Last-Modified validator.
  // Never rely solely on file size, because two different versions can share identical length.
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

function validateChunkResponseHeaders(reply, pos, end, total, validator) {
  const encoding = (reply.headers.get('content-encoding') || 'identity').toLowerCase();
  if (encoding !== 'identity') return { ok: false, reason: 'unexpected-encoding' };
  const rangeHeader = reply.headers.get('content-range') || '';
  if (rangeHeader !== `bytes ${pos}-${end}/${total}`) return { ok: false, reason: 'content-range-mismatch' };
  const contentLength = reply.headers.get('content-length');
  if (contentLength !== null && contentLength !== String(end - pos + 1)) {
    return { ok: false, reason: 'content-length-mismatch' };
  }
  const respEtag = reply.headers.get('etag');
  const respLm = reply.headers.get('last-modified')?.trim() || null;
  if (validator.etag) {
    if (respEtag !== validator.etag) return { ok: false, reason: 'etag-mismatch' };
    if (validator.lastModified && respLm && respLm !== validator.lastModified) {
      return { ok: false, reason: 'last-modified-mismatch' };
    }
  } else if (validator.lastModified) {
    // When Last-Modified is the sole validator, it MUST stay present and identical on every chunk.
    if (!respLm || respLm !== validator.lastModified) {
      return { ok: false, reason: 'last-modified-mismatch' };
    }
    if (respEtag && STRONG_ETAG.test(respEtag)) {
      if (validator.observedEtag && respEtag !== validator.observedEtag) {
        return { ok: false, reason: 'etag-mismatch' };
      }
      validator.observedEtag = respEtag;
    }
  } else {
    return { ok: false, reason: 'missing-validator' };
  }
  return { ok: true };
}

async function prepareCheckpoint(key, metaObj, signal) {
  const signature = JSON.stringify(metaObj);
  const root = await hlsStorage('range-downloads');
  const dirname = 'parts-' + key;
  const get = () => root.getDirectoryHandle(dirname, { create: true });
  let directory = await get();
  const saved = await readPart(directory, 'manifest');
  if (saved?.size === signature.length && await saved.text() === signature) return directory;
  await root.removeEntry(dirname, { recursive: true }).catch(() => {});
  directory = await get();
  await writePart(directory, 'manifest', new Blob([signature]), signal);
  return directory;
}

async function verifySavedChunk(directory, idx, expectedLen) {
  const saved = await readPart(directory, chunkName(idx));
  if (!saved || saved.size !== expectedLen) return null;
  const metaFile = await readPart(directory, chunkHashName(idx));
  if (!metaFile) return null;
  try {
    const meta = JSON.parse(await metaFile.text());
    if (meta?.size !== expectedLen || typeof meta?.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(meta.sha256)) {
      return null;
    }
    const actualHash = await sha256Hex(saved);
    return actualHash === meta.sha256 ? saved : null;
  } catch {
    return null;
  }
}

async function probeDirectRange(url, signal) {
  const probeCtrl = new AbortController();
  const timer = setTimeout(() => probeCtrl.abort(), 3500);
  try {
    const res = await fetch(url, {
      headers: { Range: 'bytes=0-0' },
      cache: 'no-store',
      credentials: 'include',
      signal: AbortSignal.any([signal, probeCtrl.signal]),
    });
    const status = res.status;
    const cfChallenge = res.headers.get('cf-mitigated') === 'challenge';
    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    const encoding = (res.headers.get('content-encoding') || 'identity').toLowerCase();
    const contentRange = res.headers.get('content-range') || '';
    const rawEtag = res.headers.get('etag');
    const lastModified = res.headers.get('last-modified');
    const finalUrl = res.url || url;
    await res.body?.cancel().catch(() => {});
    if (cfChallenge || ACCESS_DENIED_STATUSES.has(status)) {
      return { accessDenied: true, status };
    }
    if (status === 429) {
      const waitMs = parseRetryAfterMs(res.headers.get('retry-after'), 5000);
      recordHostBackoff(hostOf(finalUrl), waitMs);
      return null;
    }
    if (status !== 206 || encoding !== 'identity') return null;
    if (/^(?:text\/html|application\/json|application\/xml|text\/xml)/i.test(contentType)) return null;
    const match = /^bytes 0-0\/(\d+)$/.exec(contentRange);
    const total = Number(match?.[1]);
    if (!Number.isSafeInteger(total) || total < MIN_PARALLEL_BYTES || total > MAX_OPFS_BYTES) return null;
    const validator = buildStrictValidator(rawEtag, lastModified);
    if (!validator) return null;
    if (!(await hasStorageBudget(total))) return null;
    return { total, finalUrl, contentType, validator };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function downloadChunkRange(url, start, end, total, validator, signal, onBytes, onEvent, getReferenceRate) {
  const host = hostOf(url);
  let pos = start;
  const parts = [];
  let noProgressRetries = 0;
  let totalReconnects = 0;
  while (pos <= end) {
    signal.throwIfAborted();
    await waitWhileOffline(signal);
    await waitHostBackoff(host, signal);
    if (noProgressRetries > MAX_NO_PROGRESS_RETRIES || totalReconnects > MAX_TOTAL_RECONNECTS) {
      throw new Error('分段下载多次重连仍失败');
    }
    if (noProgressRetries > 0 || totalReconnects > 0) {
      const waitMs = noProgressRetries > 0 ? jitterBackoffMs(noProgressRetries - 1) : 120;
      onEvent?.('reconnecting');
      await sleepAbortable(waitMs, signal);
    }
    const beforePos = pos;
    const reqCtrl = new AbortController();
    const reqSignal = AbortSignal.any([signal, reqCtrl.signal]);
    let timer;
    const arm = ms => {
      clearTimeout(timer);
      timer = setTimeout(() => reqCtrl.abort(new DOMException('分段连接无响应', 'TimeoutError')), ms);
    };
    try {
      arm(CONNECT_TIMEOUT_MS);
      const reply = await fetch(url, {
        headers: {
          Range: `bytes=${pos}-${end}`,
          'If-Range': validator.ifRange,
        },
        cache: 'no-store',
        credentials: 'include',
        signal: reqSignal,
      });
      const cfChallenge = reply.headers.get('cf-mitigated') === 'challenge';
      if (cfChallenge || ACCESS_DENIED_STATUSES.has(reply.status)) {
        await reply.body?.cancel().catch(() => {});
        throw Object.assign(new Error('服务器拒绝访问（请检查登录或链接是否过期）'), {
          permanent: true,
          accessDenied: true,
          status: reply.status,
        });
      }
      if (reply.status === 429) {
        const waitMs = parseRetryAfterMs(reply.headers.get('retry-after'), 4000);
        await reply.body?.cancel().catch(() => {});
        recordHostBackoff(host, waitMs);
        onEvent?.('throttle', { waitMs });
        noProgressRetries++;
        totalReconnects++;
        await waitHostBackoff(host, signal);
        continue;
      }
      if (reply.status === 200 || reply.status === 416) {
        await reply.body?.cancel().catch(() => {});
        // RFC 9110: 200 on If-Range or 416 means resource changed or range invalid.
        // Never stitch old & new versions; abort parallel Range and fall back to clean full download.
        throw Object.assign(new Error('源文件版本已变化'), {
          permanent: true,
          resourceChanged: true,
          status: reply.status,
        });
      }
      if (reply.status !== 206 || !reply.body) {
        await reply.body?.cancel().catch(() => {});
        if (TRANSIENT_STATUSES.has(reply.status)) {
          noProgressRetries++;
          totalReconnects++;
          onEvent?.('failure');
          continue;
        }
        throw Object.assign(new Error(`媒体服务器返回 HTTP ${reply.status}`), { permanent: true, status: reply.status });
      }
      const headerCheck = validateChunkResponseHeaders(reply, pos, end, total, validator);
      if (!headerCheck.ok) {
        await reply.body.cancel().catch(() => {});
        throw Object.assign(
          new Error(headerCheck.reason === 'content-range-mismatch' ? '服务器返回的分段范围已变化' : '源文件版本已变化'),
          { permanent: true, resourceChanged: true, reason: headerCheck.reason },
        );
      }
      arm(IDLE_TIMEOUT_MS);
      const reqStartedAt = performance.now();
      let rateCheckAt = reqStartedAt;
      let rateCheckBytes = pos;
      for await (const chunk of reply.body) {
        arm(IDLE_TIMEOUT_MS);
        const remaining = end - pos + 1;
        if (remaining <= 0) {
          throw Object.assign(new Error('服务器返回的分段范围已变化'), { permanent: true, resourceChanged: true });
        }
        if (chunk.byteLength > remaining) {
          throw Object.assign(new Error('服务器返回的分段范围已变化'), { permanent: true, resourceChanged: true });
        }
        parts.push(chunk);
        pos += chunk.byteLength;
        onBytes(chunk.byteLength);
        // Peer-relative degraded-route eviction: only refresh a slow socket when sibling chunks on this
        // transfer proved the network itself is fast (>= 128 KB/s). Never thrash on steady low-bandwidth links.
        const now = performance.now();
        if (now - rateCheckAt >= 6000 && (end - pos + 1) >= 512 * 1024 && !(hostBackoffUntil.get(host) > Date.now())) {
          const bps = ((pos - rateCheckBytes) * 1000) / (now - rateCheckAt);
          const refRate = getReferenceRate?.() || 0;
          rateCheckAt = now;
          rateCheckBytes = pos;
          if (refRate >= 128 * 1024 && bps < Math.min(32 * 1024, refRate * 0.15)) {
            onEvent?.('reconnecting');
            break;
          }
        }
      }
      if (pos > beforePos) {
        noProgressRetries = 0;
        const durationMs = Math.max(1, performance.now() - reqStartedAt);
        if (pos <= end) totalReconnects++;
        else onEvent?.('success', { bytes: pos - beforePos, durationMs });
      } else {
        noProgressRetries++;
        totalReconnects++;
        onEvent?.('failure');
      }
    } catch (error) {
      signal.throwIfAborted();
      if (error?.permanent) throw error;
      if (pos > beforePos && totalReconnects < MAX_TOTAL_RECONNECTS) {
        noProgressRetries = 0;
      } else {
        noProgressRetries++;
      }
      totalReconnects++;
      onEvent?.('failure');
    } finally {
      clearTimeout(timer);
      reqCtrl.abort();
    }
  }
  const blob = new Blob(parts);
  if (blob.size !== end - start + 1) {
    throw Object.assign(new Error('分段校验大小不一致'), { permanent: true, resourceChanged: true });
  }
  return blob;
}

async function assembleRange(job, controller, update, { hostActiveCount = 1 } = {}) {
  const signal = controller.signal;
  const probe = await probeDirectRange(job.stream.url, signal);
  if (probe?.accessDenied) {
    throw Object.assign(new Error('服务器拒绝访问（请检查登录或链接是否过期）'), {
      permanent: true,
      accessDenied: true,
      status: probe.status,
    });
  }
  if (!probe) return { fallbackNative: true };

  const { total, finalUrl, contentType, validator } = probe;
  const chunkSize = total >= 128 * MiB ? DEFAULT_CHUNK_BYTES : 2 * MiB;
  const chunkCount = Math.ceil(total / chunkSize);
  const directory = await prepareCheckpoint(job.attemptId, {
    url: finalUrl,
    total,
    validator: validator.key,
    chunkSize,
    chunkCount,
  }, signal);

  // Dynamically distribute Chromium's 6 per-origin sockets across concurrent tasks on the same host.
  const hostShare = Math.max(2, Math.floor(6 / Math.max(1, hostActiveCount)));
  const maxWorkers = Math.max(2, Math.min(hostShare, Number(job.settings.connections) || 6, chunkCount));
  let dynamicLimit = maxWorkers;
  let consecutiveErrors = 0;
  let activeWorkers = 0;
  let reconnectCount = 0;
  let nextIndex = 0;
  let completed = 0;
  let restored = 0;
  let bytes = 0;
  const completedRates = [];

  const getReferenceRate = () => {
    if (!completedRates.length) return 0;
    const sorted = [...completedRates].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
  };

  const notify = (note = '') => {
    const pct = Math.min(99, Math.floor((bytes / total) * 100));
    update({
      percent: pct,
      bytes,
      totalBytes: total,
      activeLinks: Math.max(1, activeWorkers),
      reconnects: reconnectCount,
      restored,
      note,
    });
  };

  notify(`浏览器多连接加速中（${dynamicLimit} 条链路）`);

  const onEvent = (kind, info = {}) => {
    if (kind === 'success') {
      consecutiveErrors = 0;
      if (info.bytes > 0 && info.durationMs > 0) {
        completedRates.push((info.bytes * 1000) / info.durationMs);
        if (completedRates.length > 32) completedRates.shift();
      }
      if (dynamicLimit < maxWorkers) dynamicLimit = Math.min(maxWorkers, dynamicLimit + 1);
    } else if (kind === 'throttle') {
      reconnectCount++;
      consecutiveErrors++;
      dynamicLimit = Math.max(1, Math.floor(dynamicLimit / 2));
      notify(`服务器限速，自动动态降至 ${dynamicLimit} 条链路重连中…`);
    } else if (kind === 'reconnecting') {
      reconnectCount++;
      notify(`网络波动，正在自动重连续传（已恢复 ${reconnectCount} 次）…`);
    } else if (kind === 'failure') {
      consecutiveErrors++;
      if (consecutiveErrors >= 3 && dynamicLimit > 2) {
        dynamicLimit = Math.max(2, dynamicLimit - 1);
      }
    }
  };

  const runWorker = async workerId => {
    try {
      while (!signal.aborted) {
        // Dynamic link distribution: pause extra workers when AIMD scales down due to host congestion.
        while (!signal.aborted && workerId >= dynamicLimit && nextIndex < chunkCount) {
          await sleepAbortable(400, signal);
        }
        if (signal.aborted || nextIndex >= chunkCount) break;
        const idx = nextIndex++;
        const start = idx * chunkSize;
        const end = Math.min(total - 1, start + chunkSize - 1);
        const expectedLen = end - start + 1;
        const name = chunkName(idx);
        const saved = await verifySavedChunk(directory, idx, expectedLen);
        if (saved) {
          bytes += saved.size;
          completed++;
          restored++;
          notify(`浏览器多连接加速中（${Math.min(dynamicLimit, maxWorkers)} 条链路）`);
          continue;
        }
        // Clean up any partial/corrupted chunk before re-downloading.
        await removePart(directory, name);
        await removePart(directory, chunkHashName(idx));
        activeWorkers++;
        try {
          const blob = await downloadChunkRange(
            finalUrl, start, end, total, validator, signal,
            delta => {
              bytes += delta;
              notify();
            },
            onEvent,
            getReferenceRate,
          );
          if (blob.size !== expectedLen) throw Object.assign(new Error('分段校验大小不一致'), { permanent: true, resourceChanged: true });
          const digest = await sha256Hex(blob);
          await writePart(directory, name, blob, signal);
          await writePart(directory, chunkHashName(idx), new Blob([JSON.stringify({ size: expectedLen, sha256: digest })]), signal);
          completed++;
          notify(`浏览器多连接加速中（${Math.min(dynamicLimit, maxWorkers)} 条链路）`);
        } finally {
          activeWorkers = Math.max(0, activeWorkers - 1);
        }
      }
    } catch (error) {
      controller.abort(error);
    }
  };

  await Promise.all(Array.from({ length: maxWorkers }, (_, idx) => runWorker(idx)));
  signal.throwIfAborted();
  return {
    fallbackNative: false,
    extension: job.stream.kind || 'mp4',
    segmentCount: chunkCount,
    mimeType: contentType || 'application/octet-stream',
  };
}

export function prepareRange(job, refresh, options = {}) {
  let transfer = pending.get(job.attemptId);
  if (!transfer) {
    const controller = new AbortController();
    transfer = {
      controller,
      percent: 0,
      bytes: 0,
      totalBytes: 0,
      speed: 0,
      activeLinks: 0,
      reconnects: 0,
      restored: 0,
      note: '正在检测多连接分段支持…',
      fallbackNative: false,
    };
    let sampledAt = performance.now();
    let sampledBytes = 0;
    pending.set(job.attemptId, transfer);
    transfer.promise = assembleRange(job, controller, patch => {
      transfer.percent = patch.percent;
      transfer.bytes = patch.bytes;
      transfer.totalBytes = patch.totalBytes;
      transfer.activeLinks = patch.activeLinks;
      transfer.reconnects = patch.reconnects;
      transfer.restored = patch.restored;
      if (patch.note) transfer.note = patch.note;
      const now = performance.now();
      if (now - sampledAt >= 400) {
        const speed = 1000 * (patch.bytes - sampledBytes) / (now - sampledAt);
        transfer.speed = Math.round(transfer.speed ? (transfer.speed * 0.4 + speed * 0.6) : speed);
        sampledAt = now;
        sampledBytes = patch.bytes;
      }
    }, options)
      .then(async result => {
        controller.signal.throwIfAborted();
        if (result.fallbackNative) {
          transfer.fallbackNative = true;
          return;
        }
        transfer.note = '正在封装保存至下载目录…';
        const url = await storageFileUrl('create', job.attemptId, null, result.extension, result.segmentCount, {
          storageDir: 'range-downloads',
          partPrefix: 'chunk-',
          mimeType: result.mimeType,
        });
        if (!url?.startsWith('blob:')) throw new Error('浏览器无法保存多连接文件');
        Object.assign(transfer, { url, extension: result.extension });
      })
      .catch(error => {
        transfer.error = error;
      })
      .finally(refresh);
  }
  return transfer;
}

export async function pauseRange(job) {
  const transfer = pending.get(job.attemptId);
  if (!transfer) return;
  transfer.controller.abort(new DOMException('Paused by user', 'AbortError'));
  await transfer.promise.catch(() => {});
  pending.delete(job.attemptId);
  // Intentionally keep OPFS parts-<attemptId> directory intact for SHA-256 verified resume!
}

export async function releaseRange(job) {
  const transfer = pending.get(job.attemptId);
  transfer?.controller.abort();
  await transfer?.promise?.catch(() => {});
  pending.delete(job.attemptId);
  const url = job.rangeUrl || transfer?.url;
  if (url) {
    await storageFileUrl('revoke', job.attemptId, url, null, 0, {
      storageDir: 'range-downloads',
      partPrefix: 'chunk-',
    }).catch(() => {});
  }
  const directory = await hlsStorage('range-downloads').catch(() => null);
  await directory?.removeEntry('parts-' + job.attemptId, { recursive: true }).catch(() => {});
  delete job.rangeUrl;
}

export function finishRange(job) {
  pending.delete(job.attemptId);
}

import { canSaveHls, hlsStorage, storageFileUrl } from './hls-download.mjs';

export const canSaveRange = canSaveHls;

const MiB = 1024 * 1024;
const MIN_PARALLEL_BYTES = 8 * MiB;
const MAX_OPFS_BYTES = 2048 * MiB;
const DEFAULT_CHUNK_BYTES = 4 * MiB;
const LARGE_CHUNK_BYTES = 8 * MiB;
const IDLE_TIMEOUT_MS = 10_000;
const CONNECT_TIMEOUT_MS = 12_000;
const MAX_NO_PROGRESS_RETRIES = 8;
const MAX_TOTAL_RECONNECTS = 24;
const TRANSIENT_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const STRONG_ETAG = /^"[!#-\x7e]*"$/;
const DIRECT_MEDIA_KINDS = new Set(['mp4', 'webm', 'mkv', 'mov', 'm4v', 'ogv', 'avi', 'ts', 'mp3', 'm4a', 'ogg', 'wav', 'flac']);

const pending = new Map();

export function isDirectRangeKind(kind) {
  return DIRECT_MEDIA_KINDS.has(kind);
}

const chunkName = index => 'chunk-' + String(index).padStart(8, '0');

function jitterBackoffMs(attempt, baseMs = 300, maxMs = 10_000) {
  const exp = Math.min(maxMs, baseMs * (2 ** Math.min(attempt, 7)));
  return Math.max(100, Math.round(exp * (0.5 + Math.random() * 0.5)));
}

function parseRetryAfterMs(value, fallbackMs = 3500) {
  if (!value) return fallbackMs;
  const raw = String(value).trim();
  if (/^\d+$/.test(raw)) return Math.min(20_000, Math.max(500, Number.parseInt(raw, 10) * 1000));
  const ts = Date.parse(raw);
  if (Number.isFinite(ts)) return Math.min(20_000, Math.max(500, ts - Date.now()));
  return fallbackMs;
}

async function waitWhileOffline(signal) {
  if (typeof navigator === 'undefined' || navigator.onLine !== false) return;
  const deadline = Date.now() + 30_000;
  while (navigator.onLine === false && Date.now() < deadline) {
    signal.throwIfAborted();
    await new Promise(resolve => setTimeout(resolve, 500));
  }
}

async function readPart(directory, name) {
  try {
    return await (await directory.getFileHandle(name)).getFile();
  } catch (error) {
    if (error.name !== 'NotFoundError') throw error;
    return null;
  }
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
    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    const encoding = (res.headers.get('content-encoding') || 'identity').toLowerCase();
    const contentRange = res.headers.get('content-range') || '';
    const rawEtag = res.headers.get('etag');
    const lastModified = res.headers.get('last-modified');
    const finalUrl = res.url || url;
    await res.body?.cancel().catch(() => {});
    if (status !== 206 || encoding !== 'identity') return null;
    if (/^(?:text\/html|application\/json|application\/xml|text\/xml)/i.test(contentType)) return null;
    const match = /^bytes 0-0\/(\d+)$/.exec(contentRange);
    const total = Number(match?.[1]);
    if (!Number.isSafeInteger(total) || total < MIN_PARALLEL_BYTES || total > MAX_OPFS_BYTES) return null;
    if (!(await hasStorageBudget(total))) return null;
    const hasStrongEtag = Boolean(rawEtag && STRONG_ETAG.test(rawEtag));
    const validator = hasStrongEtag
      ? { etag: rawEtag, ifRange: rawEtag, key: rawEtag }
      : lastModified
        ? { lastModified, ifRange: lastModified, key: `lm:${lastModified}` }
        : { key: `size:${total}` };
    return { total, finalUrl, contentType, validator };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function downloadChunkRange(url, start, end, total, validator, signal, onBytes, onEvent) {
  let pos = start;
  const parts = [];
  let noProgressRetries = 0;
  let totalReconnects = 0;
  while (pos <= end) {
    signal.throwIfAborted();
    await waitWhileOffline(signal);
    if (noProgressRetries > MAX_NO_PROGRESS_RETRIES || totalReconnects > MAX_TOTAL_RECONNECTS) {
      throw new Error('分段下载多次重连仍失败');
    }
    if (noProgressRetries > 0 || totalReconnects > 0) {
      const waitMs = noProgressRetries > 0 ? jitterBackoffMs(noProgressRetries - 1) : 120;
      onEvent?.('reconnecting');
      await new Promise(resolve => setTimeout(resolve, waitMs));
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
          ...(validator.ifRange ? { 'If-Range': validator.ifRange } : {}),
        },
        cache: 'no-store',
        credentials: 'include',
        signal: reqSignal,
      });
      if (reply.status === 429) {
        const waitMs = parseRetryAfterMs(reply.headers.get('retry-after'), 3500);
        await reply.body?.cancel().catch(() => {});
        onEvent?.('throttle');
        noProgressRetries++;
        totalReconnects++;
        await new Promise(resolve => setTimeout(resolve, waitMs));
        continue;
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
      const rangeHeader = reply.headers.get('content-range') || '';
      const expectedRange = `bytes ${pos}-${end}/${total}`;
      if (rangeHeader !== expectedRange) {
        await reply.body.cancel().catch(() => {});
        throw Object.assign(new Error('服务器返回的分段范围已变化'), { permanent: true });
      }
      if (validator.etag && reply.headers.get('etag') !== validator.etag) {
        await reply.body.cancel().catch(() => {});
        throw Object.assign(new Error('源文件版本已变化'), { permanent: true });
      }
      arm(IDLE_TIMEOUT_MS);
      let rateCheckAt = performance.now();
      let rateCheckBytes = pos;
      for await (const chunk of reply.body) {
        arm(IDLE_TIMEOUT_MS);
        const remaining = end - pos + 1;
        if (remaining <= 0) break;
        const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
        parts.push(slice);
        pos += slice.byteLength;
        onBytes(slice.byteLength);
        const now = performance.now();
        if (now - rateCheckAt >= 6000 && (end - pos + 1) >= 512 * 1024) {
          const bps = ((pos - rateCheckBytes) * 1000) / (now - rateCheckAt);
          rateCheckAt = now;
          rateCheckBytes = pos;
          if (bps < 24 * 1024) {
            onEvent?.('reconnecting');
            break;
          }
        }
      }
      if (pos > beforePos) {
        noProgressRetries = 0;
        if (pos <= end) totalReconnects++;
        else onEvent?.('success');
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
  return new Blob(parts);
}

async function assembleRange(job, controller, update, { hostActiveCount = 1 } = {}) {
  const signal = controller.signal;
  const probe = await probeDirectRange(job.stream.url, signal);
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
  let bytes = 0;

  const notify = (note = '') => {
    const pct = Math.min(99, Math.floor((bytes / total) * 100));
    update({
      percent: pct,
      bytes,
      totalBytes: total,
      activeLinks: Math.max(1, activeWorkers),
      reconnects: reconnectCount,
      note,
    });
  };

  notify(`浏览器多连接加速中（${dynamicLimit} 条链路）`);

  const onEvent = kind => {
    if (kind === 'success') {
      consecutiveErrors = 0;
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
          await new Promise(resolve => setTimeout(resolve, 400));
        }
        if (signal.aborted || nextIndex >= chunkCount) break;
        const idx = nextIndex++;
        const start = idx * chunkSize;
        const end = Math.min(total - 1, start + chunkSize - 1);
        const expectedLen = end - start + 1;
        const name = chunkName(idx);
        const saved = await readPart(directory, name);
        if (saved && saved.size === expectedLen) {
          bytes += saved.size;
          completed++;
          notify(`浏览器多连接加速中（${Math.min(dynamicLimit, maxWorkers)} 条链路）`);
          continue;
        }
        activeWorkers++;
        try {
          const blob = await downloadChunkRange(
            finalUrl, start, end, total, validator, signal,
            delta => {
              bytes += delta;
              notify();
            },
            onEvent,
          );
          if (blob.size !== expectedLen) throw new Error('分段校验大小不一致');
          await writePart(directory, name, blob, signal);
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

export async function releaseRange(job) {
  const transfer = pending.get(job.attemptId);
  transfer?.controller.abort();
  await transfer?.promise;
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

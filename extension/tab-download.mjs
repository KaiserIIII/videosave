import { browserApi } from './browser.mjs';
import { canSaveHls, hlsStorage, storageFileUrl } from './hls-download.mjs';

export const canSaveTabDownload = canSaveHls;

const MiB = 1024 * 1024;
const CHUNK_BYTES = 4 * MiB; // Window of 8 Telegram MTProto 512 KiB parts; fetched 4-at-a-time inside the tab
const MAX_NON_RANGED_SW_BYTES = 64 * MiB;
const MAX_OPFS_BYTES = 4096 * MiB;
const MAX_RETRIES = 6;
const TRANSIENT_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const ACCESS_DENIED_STATUSES = new Set([401, 402, 403, 407, 410, 451]);
const SAFE_MEDIA_KINDS = new Set(['mp4', 'webm', 'mkv', 'mov', 'm4v', 'ogv', 'avi', 'ts', 'mp3', 'm4a', 'ogg', 'wav', 'flac']);

const pending = new Map();
let tabCloseRegistered = false;

const chunkName = index => 'chunk-' + String(index).padStart(8, '0');

export function isTabBoundUrlAllowed(urlString, expectedOrigin) {
  if (typeof urlString !== 'string' || typeof expectedOrigin !== 'string' || !expectedOrigin) return false;
  if (urlString.startsWith('blob:')) {
    const inner = URL.parse(urlString.slice(5));
    return Boolean(inner && ['http:', 'https:'].includes(inner.protocol) && inner.origin === expectedOrigin);
  }
  const parsed = URL.parse(urlString);
  return Boolean(parsed && ['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password && parsed.origin === expectedOrigin);
}

export function sniffMediaContainer(bytes, contentType = '', fallbackKind = 'mp4') {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 4) return null;
  const mime = String(contentType || '').split(';')[0].trim().toLowerCase();
  if (/^(?:text\/|application\/(?:json|xml|javascript|xhtml\+xml))/i.test(mime)) return null;

  // Reject HTML, XML, MPD, JSON text payloads regardless of Content-Type.
  let lead = 0;
  while (lead < Math.min(bytes.byteLength, 32) && (bytes[lead] === 0x20 || bytes[lead] === 0x09 || bytes[lead] === 0x0a || bytes[lead] === 0x0d)) {
    lead++;
  }
  if (lead < bytes.byteLength) {
    const first = bytes[lead];
    if (first === 0x3c || first === 0x7b || first === 0x5b) {
      // '<' (HTML/XML/MPD), '{' or '[' (JSON)
      const headText = String.fromCharCode(...bytes.subarray(lead, Math.min(bytes.byteLength, lead + 24))).toLowerCase();
      if (headText.startsWith('<!doctype') || headText.startsWith('<html') || headText.startsWith('<?xml') ||
          headText.startsWith('<mpd') || headText.startsWith('<svg') || headText.startsWith('{"') || headText.startsWith('[{')) {
        return null;
      }
    }
  }

  // MP4 / MOV / M4V / M4A (ISO BMFF boxes: ftyp, moov, wide, free, mdat)
  if (bytes.byteLength >= 8) {
    const box = String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]);
    if (['ftyp', 'moov', 'wide', 'free', 'mdat'].includes(box)) {
      if (mime === 'video/quicktime' || (box === 'ftyp' && bytes.byteLength >= 12 &&
          String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]) === 'qt  ')) {
        return 'mov';
      }
      if (mime === 'audio/mp4' || mime === 'audio/x-m4a') return 'm4a';
      return 'mp4';
    }
  }
  // WebM / Matroska (EBML header: 1A 45 DF A3)
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
    if (mime === 'video/x-matroska') return 'mkv';
    return 'webm';
  }
  // Ogg
  if (bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53) {
    return mime.startsWith('audio/') ? 'ogg' : 'ogv';
  }
  // RIFF (AVI / WAV)
  if (bytes.byteLength >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46) {
    const kind = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
    if (kind === 'AVI ') return 'avi';
    if (kind === 'WAVE') return 'wav';
  }
  // FLAC
  if (bytes[0] === 0x66 && bytes[1] === 0x4c && bytes[2] === 0x61 && bytes[3] === 0x43) return 'flac';
  // MPEG-TS (0x47 sync byte)
  if (bytes[0] === 0x47 && (bytes.byteLength <= 188 || bytes[188] === 0x47)) return 'ts';
  // MP3 (ID3 tag or MPEG sync)
  if ((bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0)) {
    return mime.startsWith('video/') ? 'mp4' : 'mp3';
  }
  // Fallback when server explicitly declares video/* or audio/* and payload is binary (not HTML/XML/JSON)
  if (mime.startsWith('video/') || mime.startsWith('audio/')) {
    const byMime = {
      'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov', 'video/x-matroska': 'mkv',
      'video/ogg': 'ogv', 'video/x-msvideo': 'avi', 'video/mp2t': 'ts',
      'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/ogg': 'ogg', 'audio/wav': 'wav', 'audio/flac': 'flac',
    }[mime];
    if (byMime) return byMime;
    if (SAFE_MEDIA_KINDS.has(fallbackKind)) return fallbackKind;
    return mime.startsWith('audio/') ? 'm4a' : 'mp4';
  }
  return null;
}

function decodeBase64(b64) {
  const binary = atob(b64);
  const len = binary.length;
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) out[i] = binary.charCodeAt(i);
  return out;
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

function jitterBackoffMs(attempt, baseMs = 350, maxMs = 8000) {
  const exp = Math.min(maxMs, baseMs * (2 ** Math.min(attempt, 6)));
  return Math.max(120, Math.round(exp * (0.6 + Math.random() * 0.4)));
}

function parseRetryAfterMs(value, fallbackMs = 3500) {
  if (!value) return fallbackMs;
  const raw = String(value).trim();
  if (/^\d+$/.test(raw)) return Math.min(30_000, Math.max(500, Number.parseInt(raw, 10) * 1000));
  const ts = Date.parse(raw);
  if (Number.isFinite(ts)) return Math.min(30_000, Math.max(500, ts - Date.now()));
  return fallbackMs;
}

async function readPart(directory, name) {
  try {
    return await (await directory.getFileHandle(name)).getFile();
  } catch (error) {
    if (error.name !== 'NotFoundError') throw error;
    return null;
  }
}

async function writePart(directory, name, data, signal) {
  signal.throwIfAborted();
  const handle = await directory.getFileHandle(name, { create: true });
  const writer = await handle.createWritable();
  try {
    signal.throwIfAborted();
    await writer.write(data);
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
  if (!size || !navigator.storage?.estimate) return true;
  try {
    const { quota, usage } = await navigator.storage.estimate();
    if (!Number.isFinite(quota) || !Number.isFinite(usage)) return true;
    return (quota - usage) >= size * 1.3 + 32 * MiB;
  } catch {
    return true;
  }
}

/**
 * Executed in the target tab's MAIN world (stateless, zero globals, zero postMessage).
 * Probes direct non-MSE `blob:` URLs to verify they are real media blobs (not MediaSource MSE)
 * and checks runtime content-protection markers.
 */
async function probeBlobsInPage(expectedOrigin, urls) {
  if (location.origin !== expectedOrigin) return {};
  const collectMedia = () => {
    const roots = [document];
    const nodes = new Set(document.querySelectorAll('video, audio'));
    let walked = 0;
    for (const root of roots) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      for (let node = walker.nextNode(); node && walked++ < 2000 && roots.length < 16; node = walker.nextNode()) {
        if (node.shadowRoot) {
          roots.push(node.shadowRoot);
          for (const m of node.shadowRoot.querySelectorAll('video, audio')) nodes.add(m);
        }
      }
    }
    return [...nodes];
  };
  const closestDeep = (el, selector) => {
    for (let cur = el; cur; cur = cur.parentElement ?? cur.getRootNode?.()?.host) {
      if (cur.matches?.(selector)) return cur;
    }
    return null;
  };
  const isProtectedVideo = video => {
    if (!video) return false;
    if (video.mediaKeys) return true;
    // Telegram Web's "Restrict Saving Content" marker (`.Message.is-protected`) and hidden
    // viewer actions do not block a user-requested save from their own signed-in tab.
    // DRM stays blocked above; every other site keeps the strict content-protection markers.
    if (location.hostname === 'web.telegram.org') return false;
    return Boolean(closestDeep(video, '.no-forwards, .is-protected, .protected-content, [data-protected="true"], [data-noforwards="true"], [data-restrict-saving="true"]'));
  };
  const encodeB64 = bytes => {
    let str = '';
    for (let i = 0; i < bytes.length; i++) str += String.fromCharCode(bytes[i]);
    return btoa(str);
  };
  const videos = collectMedia();
  const results = {};
  for (const url of urls.slice(0, 12)) {
    if (typeof url !== 'string' || !url.startsWith('blob:' + expectedOrigin + '/')) continue;
    const matched = videos.find(node => node.currentSrc === url || node.src === url);
    if (matched && isProtectedVideo(matched)) {
      results[url] = { restricted: true };
      continue;
    }
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1500) });
      if (!res.ok) continue;
      const blob = await res.blob();
      if (!blob.size) continue;
      const head = new Uint8Array(await blob.slice(0, 512).arrayBuffer());
      results[url] = {
        ok: true,
        size: blob.size,
        mime: blob.type || res.headers.get('content-type') || '',
        headB64: encodeB64(head),
      };
    } catch {
      // MSE MediaSource blobs throw TypeError on fetch() — intentionally skipped.
    }
  }
  return results;
}

export async function probeTabBlobs(tabId, frameId, expectedOrigin, urls) {
  if (!Number.isSafeInteger(tabId) || !expectedOrigin || !urls?.length) return {};
  const target = Number.isSafeInteger(frameId) ? { tabId, frameIds: [frameId] } : { tabId };
  let raw = {};
  try {
    const [res] = await browserApi.scripting.executeScript({
      target,
      world: 'MAIN',
      func: probeBlobsInPage,
      args: [expectedOrigin, urls.slice(0, 12)],
    });
    raw = res?.result || {};
  } catch {
    return {};
  }
  const verified = {};
  for (const [url, info] of Object.entries(raw)) {
    if (info?.restricted) {
      verified[url] = { restricted: true };
      continue;
    }
    if (!info?.ok || !info.headB64 || !Number.isSafeInteger(info.size) || info.size <= 0) continue;
    const headBytes = decodeBase64(info.headB64);
    const kind = sniffMediaContainer(headBytes, info.mime, 'mp4');
    if (!kind) continue;
    verified[url] = { ok: true, kind, mime: info.mime, size: info.size };
  }
  return verified;
}

/**
 * Executed in the target tab's MAIN world (stateless, zero globals).
 * Probes a same-origin page-SW or blob URL and enforces runtime content-protection checks.
 */
async function probeTabStreamInPage(expectedOrigin, url) {
  if (location.origin !== expectedOrigin) return { error: 'origin-changed' };
  const isSame = url.startsWith('blob:')
    ? url.startsWith('blob:' + expectedOrigin + '/')
    : (() => { try { return new URL(url).origin === expectedOrigin; } catch { return false; } })();
  if (!isSame) return { error: 'cross-origin' };

  const collectMedia = () => {
    const roots = [document];
    const nodes = new Set(document.querySelectorAll('video, audio'));
    let walked = 0;
    for (const root of roots) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      for (let node = walker.nextNode(); node && walked++ < 2000 && roots.length < 16; node = walker.nextNode()) {
        if (node.shadowRoot) {
          roots.push(node.shadowRoot);
          for (const m of node.shadowRoot.querySelectorAll('video, audio')) nodes.add(m);
        }
      }
    }
    return [...nodes];
  };
  const closestDeep = (el, selector) => {
    for (let cur = el; cur; cur = cur.parentElement ?? cur.getRootNode?.()?.host) {
      if (cur.matches?.(selector)) return cur;
    }
    return null;
  };
  const isProtectedVideo = video => {
    if (!video) return false;
    if (video.mediaKeys) return true;
    // Telegram Web's "Restrict Saving Content" marker (`.Message.is-protected`) and hidden
    // viewer actions do not block a user-requested save from their own signed-in tab.
    // DRM stays blocked above; every other site keeps the strict content-protection markers.
    if (location.hostname === 'web.telegram.org') return false;
    return Boolean(closestDeep(video, '.no-forwards, .is-protected, .protected-content, [data-protected="true"], [data-noforwards="true"], [data-restrict-saving="true"]'));
  };

  for (const video of collectMedia()) {
    if ((video.currentSrc === url || video.src === url) && isProtectedVideo(video)) {
      return { restricted: true };
    }
  }
  if (location.hostname !== 'web.telegram.org' && document.body?.classList?.contains('no-forwards')) {
    return { restricted: true };
  }

  const encodeB64 = bytes => {
    let str = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      str += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return btoa(str);
  };

  if (url.startsWith('blob:')) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) return { error: 'http-status', status: res.status };
      const blob = await res.blob();
      if (!blob.size) return { error: 'empty-media' };
      const head = new Uint8Array(await blob.slice(0, 512).arrayBuffer());
      return {
        ok: true,
        mode: 'blob',
        total: blob.size,
        contentType: blob.type || res.headers.get('content-type') || '',
        headB64: encodeB64(head),
      };
    } catch {
      return { error: 'mse-blob' };
    }
  }

  try {
    const res = await fetch(url, {
      headers: { Range: 'bytes=0-0' },
      cache: 'no-store',
      credentials: 'include',
      signal: AbortSignal.timeout(25_000),
    });
    const status = res.status;
    const cfChallenge = res.headers.get('cf-mitigated') === 'challenge';
    const contentType = res.headers.get('content-type') || '';
    const contentRange = res.headers.get('content-range') || '';
    const contentLength = res.headers.get('content-length') || '';
    const disposition = res.headers.get('content-disposition') || '';
    const retryAfter = res.headers.get('retry-after') || '';
    const etag = res.headers.get('etag') || '';
    const filename = /(?:^|;)\s*filename\*=UTF-8'[^']*'([^;]+)/i.exec(disposition)?.[1] ||
      /(?:^|;)\s*filename=(?:"([^"]+)"|([^;]+))/i.exec(disposition)?.slice(1).find(Boolean) || '';
    await res.body?.cancel().catch(() => {});

    if (cfChallenge || [401, 402, 403, 407, 410, 451].includes(status)) {
      return { accessDenied: true, status };
    }
    if (status === 429) {
      return { error: 'rate-limited', status, retryAfter };
    }
    if (status === 206) {
      // Accept both bytes 0-0/<total> and clamped first-chunk responses like bytes 0-524287/<total>.
      const match = /^bytes 0-(\d+)\/(\d+)$/i.exec(contentRange.trim());
      const total = Number(match?.[2]);
      if (!Number.isSafeInteger(total) || total <= 0) return { error: 'bad-range', status };
      return { ok: true, mode: 'range', total, contentType, filename, etag };
    }
    if (status === 200) {
      const total = /^\d+$/.test(contentLength.trim()) ? Number(contentLength.trim()) : 0;
      return { ok: true, mode: 'full', total, contentType, filename, etag };
    }
    return { error: 'http-status', status };
  } catch (err) {
    return { error: 'network', message: err?.message || 'fetch failed' };
  }
}

/**
 * Executed in the target tab's MAIN world (stateless, zero globals).
 * Reads a single bounded slice (`blob:` zero-copy slice, `range` 206 window, or bounded `full` 200 SW response).
 */
async function readTabChunkInPage(expectedOrigin, url, mode, start, end, maxFullBytes) {
  if (location.origin !== expectedOrigin) return { error: 'origin-changed' };
  const encodeB64 = bytes => {
    let str = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      str += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return btoa(str);
  };

  if (mode === 'blob') {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
      if (!res.ok) return { error: 'http-status', status: res.status };
      const blob = await res.blob();
      if (start >= blob.size) return { ok: true, done: true, actualStart: start, actualEnd: start - 1, total: blob.size, b64: '' };
      const sliceEnd = Math.min(blob.size, end + 1);
      const buf = new Uint8Array(await blob.slice(start, sliceEnd).arrayBuffer());
      return {
        ok: true,
        actualStart: start,
        actualEnd: start + buf.byteLength - 1,
        total: blob.size,
        contentType: blob.type || res.headers.get('content-type') || '',
        b64: encodeB64(buf),
      };
    } catch {
      return { error: 'mse-blob' };
    }
  }

  if (mode === 'full') {
    try {
      const res = await fetch(url, { cache: 'no-store', credentials: 'include', signal: AbortSignal.timeout(45_000) });
      const status = res.status;
      if (res.headers.get('cf-mitigated') === 'challenge' || [401, 402, 403, 407, 410, 451].includes(status)) {
        await res.body?.cancel().catch(() => {});
        return { accessDenied: true, status };
      }
      if (status !== 200 || !res.body) {
        await res.body?.cancel().catch(() => {});
        return { error: 'http-status', status, retryAfter: res.headers.get('retry-after') || '' };
      }
      const contentType = res.headers.get('content-type') || '';
      const reader = res.body.getReader();
      const chunks = [];
      let received = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          received += value.byteLength;
          if (received > maxFullBytes) {
            await reader.cancel().catch(() => {});
            return { error: 'too-large-non-ranged' };
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
      const merged = new Uint8Array(received);
      let pos = 0;
      for (const c of chunks) {
        merged.set(c, pos);
        pos += c.byteLength;
      }
      return {
        ok: true,
        actualStart: 0,
        actualEnd: received - 1,
        total: received,
        contentType,
        b64: encodeB64(merged),
      };
    } catch (err) {
      return { error: 'network', message: err?.message || 'fetch failed' };
    }
  }

  // mode === 'range'
  try {
    const res = await fetch(url, {
      headers: { Range: `bytes=${start}-${end}` },
      cache: 'no-store',
      credentials: 'include',
      signal: AbortSignal.timeout(45_000),
    });
    const status = res.status;
    if (res.headers.get('cf-mitigated') === 'challenge' || [401, 402, 403, 407, 410, 451].includes(status)) {
      await res.body?.cancel().catch(() => {});
      return { accessDenied: true, status };
    }
    if (status === 429) {
      const retryAfter = res.headers.get('retry-after') || '';
      await res.body?.cancel().catch(() => {});
      return { error: 'rate-limited', status, retryAfter };
    }
    if (status !== 206 || !res.body) {
      await res.body?.cancel().catch(() => {});
      return { error: 'http-status', status };
    }
    const contentRange = res.headers.get('content-range') || '';
    const match = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(contentRange.trim());
    if (!match) {
      await res.body?.cancel().catch(() => {});
      return { error: 'bad-range', status };
    }
    const actualStart = Number(match[1]);
    const actualEnd = Number(match[2]);
    const total = Number(match[3]);
    const expectedLen = actualEnd - actualStart + 1;
    // Allow Service Workers (such as Telegram Web A/K MTProto SW) to clamp or align 206 chunk boundaries safely.
    if (!Number.isSafeInteger(actualStart) || !Number.isSafeInteger(actualEnd) || !Number.isSafeInteger(total) ||
        actualStart > start || actualEnd < start || actualEnd >= total || expectedLen <= 0 || expectedLen > 8 * 1024 * 1024) {
      await res.body?.cancel().catch(() => {});
      return { error: 'range-mismatch', status };
    }
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength !== expectedLen) {
      return { error: 'chunk-size-mismatch' };
    }
    const firstSlice = actualStart < start ? buf.subarray(start - actualStart) : buf;
    const windowEnd = Math.min(end, total - 1);
    const contentType = res.headers.get('content-type') || '';
    const etag = res.headers.get('etag') || '';
    // Telegram Web A's Service Worker serves exactly one 512 KiB MTProto part per Range response.
    // Batch the remaining parts of this 4 MiB window with a small in-tab worker pool so a single
    // IPC/OPFS round-trip covers up to 8 parts instead of one; any other server keeps the old path.
    const CLAMPED_PART_BYTES = 512 * 1024;
    const MAX_PARALLEL_PARTS = 4;
    const batchable = actualStart === start && expectedLen === CLAMPED_PART_BYTES && actualEnd < windowEnd;
    if (!batchable) {
      return { ok: true, actualStart: start, actualEnd, total, contentType, etag, b64: encodeB64(firstSlice) };
    }
    const merged = new Uint8Array(windowEnd - start + 1);
    merged.set(firstSlice, 0);
    const remainingPositions = [];
    for (let pos = actualEnd + 1; pos <= windowEnd; pos += expectedLen) remainingPositions.push(pos);
    let nextIndex = 0;
    let batchError = null;
    const fetchPart = async pos => {
      const partEnd = Math.min(windowEnd, pos + expectedLen - 1);
      const partRes = await fetch(url, {
        headers: { Range: `bytes=${pos}-${partEnd}` },
        cache: 'no-store',
        credentials: 'include',
        signal: AbortSignal.timeout(45_000),
      });
      const partStatus = partRes.status;
      if (partRes.headers.get('cf-mitigated') === 'challenge' || [401, 402, 403, 407, 410, 451].includes(partStatus)) {
        await partRes.body?.cancel().catch(() => {});
        return { accessDenied: true, status: partStatus };
      }
      if (partStatus === 429) {
        const retryAfter = partRes.headers.get('retry-after') || '';
        await partRes.body?.cancel().catch(() => {});
        return { error: 'rate-limited', status: partStatus, retryAfter };
      }
      if (partStatus !== 206 || !partRes.body) {
        await partRes.body?.cancel().catch(() => {});
        return { error: 'http-status', status: partStatus };
      }
      const partMatch = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec((partRes.headers.get('content-range') || '').trim());
      const partStart = Number(partMatch?.[1]);
      const partActualEnd = Number(partMatch?.[2]);
      const partTotal = Number(partMatch?.[3]);
      if (!partMatch || partTotal !== total || partStart > pos || partActualEnd < pos || partActualEnd >= total) {
        await partRes.body?.cancel().catch(() => {});
        return { error: 'range-mismatch', status: partStatus };
      }
      const partLen = partActualEnd - partStart + 1;
      if (!Number.isSafeInteger(partLen) || partLen <= 0 || partLen > 8 * 1024 * 1024) {
        await partRes.body?.cancel().catch(() => {});
        return { error: 'range-mismatch', status: partStatus };
      }
      const partBuf = new Uint8Array(await partRes.arrayBuffer());
      if (partBuf.byteLength !== partLen) return { error: 'chunk-size-mismatch' };
      const copyStart = Math.max(pos, partStart);
      const copyEnd = Math.min(partEnd, partActualEnd);
      if (copyEnd < copyStart) return { error: 'range-mismatch', status: partStatus };
      merged.set(partBuf.subarray(copyStart - partStart, copyEnd - partStart + 1), copyStart - start);
      return { ok: true, coveredTo: copyEnd };
    };
    const worker = async () => {
      while (!batchError) {
        const index = nextIndex++;
        if (index >= remainingPositions.length) return;
        const pos = remainingPositions[index];
        try {
          const part = await fetchPart(pos);
          if (part?.ok) {
            if (part.coveredTo < Math.min(windowEnd, pos + expectedLen - 1)) batchError = { error: 'range-mismatch' };
          } else {
            batchError = part || { error: 'network' };
          }
        } catch (err) {
          batchError = { error: 'network', message: err?.message || 'fetch failed' };
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(MAX_PARALLEL_PARTS, remainingPositions.length) }, worker));
    if (batchError) return batchError;
    return {
      ok: true,
      actualStart: start,
      actualEnd: windowEnd,
      total,
      contentType,
      etag,
      b64: encodeB64(merged),
    };
  } catch (err) {
    return { error: 'network', message: err?.message || 'fetch failed' };
  }
}

async function execInTab(tabId, frameId, func, args) {
  const target = Number.isSafeInteger(frameId) ? { tabId, frameIds: [frameId] } : { tabId };
  try {
    const [res] = await browserApi.scripting.executeScript({ target, world: 'MAIN', func, args });
    if (!res) throw Object.assign(new Error('原标签页已关闭，无法继续读取页面媒体流'), { permanent: true, tabClosed: true });
    return res.result;
  } catch (error) {
    if (error?.permanent) throw error;
    const msg = String(error?.message || '');
    if (/No tab with id|Cannot access|Frame .* was removed|tab was closed/i.test(msg)) {
      throw Object.assign(new Error('原标签页已关闭或已离开，无法继续读取页面媒体流'), { permanent: true, tabClosed: true });
    }
    throw error;
  }
}

async function prepareTabCheckpoint(key, meta, signal) {
  const root = await hlsStorage('tab-downloads');
  const dirname = 'parts-' + key;
  const get = () => root.getDirectoryHandle(dirname, { create: true });
  let directory = await get();
  const saved = await readPart(directory, 'manifest');
  if (saved) {
    try {
      const prev = JSON.parse(await saved.text());
      if (prev && prev.url === meta.url && prev.total === meta.total && prev.mode === meta.mode &&
          Number.isSafeInteger(prev.nextOffset) && Number.isSafeInteger(prev.partCount) &&
          prev.nextOffset >= 0 && prev.partCount >= 0) {
        // Verify all claimed saved OPFS parts actually exist and sum to prev.nextOffset.
        let verifiedBytes = 0;
        let allValid = true;
        for (let i = 0; i < prev.partCount; i++) {
          const part = await readPart(directory, chunkName(i));
          if (!part?.size) { allValid = false; break; }
          verifiedBytes += part.size;
        }
        if (allValid && verifiedBytes === prev.nextOffset) {
          return { directory, state: prev };
        }
      }
    } catch {}
  }
  await root.removeEntry(dirname, { recursive: true }).catch(() => {});
  directory = await get();
  const initial = {
    url: meta.url,
    total: meta.total,
    mode: meta.mode,
    contentType: meta.contentType || '',
    extension: meta.extension || 'mp4',
    nextOffset: 0,
    partCount: 0,
  };
  await writePart(directory, 'manifest', new Blob([JSON.stringify(initial)]), signal);
  return { directory, state: initial };
}

function classifyTabError(res) {
  if (res?.restricted) {
    return Object.assign(new Error('该频道或页面已开启「禁止保存内容」保护，VideoSave 遵循站点访问限制，不绕过受保护内容。'), {
      permanent: true,
      accessDenied: true,
      restricted: true,
    });
  }
  if (res?.accessDenied || ACCESS_DENIED_STATUSES.has(res?.status)) {
    return Object.assign(new Error('服务器拒绝访问（请检查登录状态或内容保存权限）'), {
      permanent: true,
      accessDenied: true,
      status: res?.status,
    });
  }
  if (res?.error === 'origin-changed' || res?.error === 'cross-origin') {
    return Object.assign(new Error('原标签页已离开目标站点，已停止读取'), { permanent: true });
  }
  if (res?.error === 'mse-blob') {
    return Object.assign(new Error('该视频使用浏览器流式缓冲区（MSE），无法作为静态文件直接读取'), { permanent: true });
  }
  if (res?.error === 'too-large-non-ranged') {
    return Object.assign(new Error('页面流不支持分段读取且体积超过安全上限'), { permanent: true });
  }
  if (res?.error === 'empty-media') {
    return Object.assign(new Error('页面媒体内容为空或尚未加载完成'), { permanent: true });
  }
  if (res?.error === 'http-status' && !TRANSIENT_STATUSES.has(res?.status)) {
    return Object.assign(new Error(res.status === 404
      ? '页面临时视频流已失效，请在原标签页重新播放视频后再试'
      : `页面媒体流返回 HTTP ${res.status}`), { permanent: true, status: res.status });
  }
  return Object.assign(new Error('读取页面媒体流失败，请保持原标签页打开后重试'), {
    permanent: false,
    status: res?.status,
    retryAfter: res?.retryAfter,
  });
}

async function assembleTabDownload(job, controller, update) {
  const signal = controller.signal;
  const { url, tabId, frameId, tabOrigin, kind } = job.stream;
  if (!Number.isSafeInteger(tabId) || !isTabBoundUrlAllowed(url, tabOrigin)) {
    throw Object.assign(new Error('无效的标签页媒体来源'), { permanent: true });
  }

  update({ percent: 0, bytes: 0, totalBytes: 0, note: '正在验证页面媒体流…' });
  let probe;
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    probe = await execInTab(tabId, frameId, probeTabStreamInPage, [tabOrigin, url]);
    if (probe?.ok) break;
    const err = classifyTabError(probe);
    if (err.permanent || attempt >= MAX_RETRIES) throw err;
    const waitMs = probe?.status === 429 ? parseRetryAfterMs(probe.retryAfter) : jitterBackoffMs(attempt);
    await sleepAbortable(waitMs, signal);
  }

  if (probe.total > MAX_OPFS_BYTES) {
    throw Object.assign(new Error('视频体积超过浏览器本地缓存安全上限（4 GB）'), { permanent: true });
  }
  if (probe.total > 0 && !(await hasStorageBudget(probe.total))) {
    throw Object.assign(new Error('磁盘空间不足，无法继续保存'), { permanent: true, noSpace: true });
  }

  let extension = SAFE_MEDIA_KINDS.has(kind) ? kind : 'mp4';
  if (probe.headB64) {
    const headBytes = decodeBase64(probe.headB64);
    const sniffed = sniffMediaContainer(headBytes, probe.contentType, extension);
    if (!sniffed) {
      throw Object.assign(new Error('页面返回的不是有效媒体文件（已拦截错误页或清单）'), { permanent: true });
    }
    extension = sniffed;
  }

  const { directory, state } = await prepareTabCheckpoint(job.attemptId, {
    url,
    total: probe.total,
    mode: probe.mode,
    contentType: probe.contentType,
    extension,
  }, signal);

  let offset = state.nextOffset;
  let partCount = state.partCount;
  let total = probe.total;
  let finalMime = probe.contentType || state.contentType || '';
  if (state.extension && SAFE_MEDIA_KINDS.has(state.extension)) extension = state.extension;

  if (probe.mode === 'full') {
    if (offset > 0 && partCount > 0 && total > 0 && offset === total) {
      return { extension, segmentCount: partCount, mimeType: finalMime || 'video/mp4', filename: probe.filename };
    }
    update({ percent: 5, bytes: 0, totalBytes: total, note: '正在从当前标签页读取媒体流…' });
    let result;
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      result = await execInTab(tabId, frameId, readTabChunkInPage, [tabOrigin, url, 'full', 0, 0, MAX_NON_RANGED_SW_BYTES]);
      if (result?.ok) break;
      const err = classifyTabError(result);
      if (err.permanent || attempt >= MAX_RETRIES) throw err;
      await sleepAbortable(jitterBackoffMs(attempt), signal);
    }
    const bytes = decodeBase64(result.b64);
    const sniffed = sniffMediaContainer(bytes, result.contentType || finalMime, extension);
    if (!sniffed) {
      throw Object.assign(new Error('页面返回的不是有效媒体文件（已拦截错误页或清单）'), { permanent: true });
    }
    extension = sniffed;
    finalMime = result.contentType || finalMime || 'video/mp4';
    await writePart(directory, chunkName(0), bytes, signal);
    partCount = 1;
    offset = bytes.byteLength;
    total = bytes.byteLength;
    await writePart(directory, 'manifest', new Blob([JSON.stringify({
      url, total, mode: 'full', contentType: finalMime, extension, nextOffset: offset, partCount,
    })]), signal);
    update({ percent: 99, bytes: offset, totalBytes: total, note: '正在封装保存至下载目录…' });
    return { extension, segmentCount: partCount, mimeType: finalMime, filename: probe.filename };
  }

  // Ranged Service Worker stream (`mode === 'range'`) or zero-copy sliced `blob:` (`mode === 'blob'`)
  update({
    percent: total > 0 ? Math.min(99, Math.floor((offset / total) * 100)) : 0,
    bytes: offset,
    totalBytes: total,
    note: offset > 0 ? '正在从校验断点继续读取页面媒体流…' : '正在从当前标签页读取媒体流…',
  });

  while (offset < total) {
    signal.throwIfAborted();
    const requestedEnd = Math.min(total - 1, offset + CHUNK_BYTES - 1);
    let chunkRes;
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      chunkRes = await execInTab(tabId, frameId, readTabChunkInPage, [tabOrigin, url, probe.mode, offset, requestedEnd, 0]);
      if (chunkRes?.ok) break;
      const err = classifyTabError(chunkRes);
      if (err.permanent || attempt >= MAX_RETRIES) throw err;
      const waitMs = chunkRes?.status === 429 ? parseRetryAfterMs(chunkRes.retryAfter) : jitterBackoffMs(attempt);
      update({
        percent: Math.min(99, Math.floor((offset / total) * 100)),
        bytes: offset,
        totalBytes: total,
        note: `标签页流波动，正在自动重连（第 ${attempt + 1}/${MAX_RETRIES} 次）…`,
      });
      await sleepAbortable(waitMs, signal);
    }

    if (chunkRes.done) break;
    if (chunkRes.total !== total) {
      throw Object.assign(new Error('页面媒体流大小已变化，已停止拼接以保护文件完整'), { permanent: true });
    }
    const bytes = decodeBase64(chunkRes.b64);
    if (!bytes.byteLength) {
      throw Object.assign(new Error('页面媒体流返回空分片'), { permanent: true });
    }
    if (offset === 0) {
      const sniffed = sniffMediaContainer(bytes, chunkRes.contentType || finalMime, extension);
      if (!sniffed) {
        throw Object.assign(new Error('页面返回的不是有效媒体文件（已拦截错误页或清单）'), { permanent: true });
      }
      extension = sniffed;
    }
    if (chunkRes.contentType && !finalMime) finalMime = chunkRes.contentType;
    await writePart(directory, chunkName(partCount), bytes, signal);
    partCount++;
    offset += bytes.byteLength;
    await writePart(directory, 'manifest', new Blob([JSON.stringify({
      url, total, mode: probe.mode, contentType: finalMime, extension, nextOffset: offset, partCount,
    })]), signal);
    update({
      percent: Math.min(99, Math.floor((offset / total) * 100)),
      bytes: offset,
      totalBytes: total,
      note: '正在从当前标签页读取媒体流…',
    });
  }

  if (offset !== total || partCount < 1) {
    throw Object.assign(new Error('页面媒体流下载不完整'), { permanent: true });
  }
  return {
    extension,
    segmentCount: partCount,
    mimeType: finalMime || (extension === 'webm' ? 'video/webm' : 'video/mp4'),
    filename: probe.filename,
  };
}

export function registerTabDownloadGuards() {
  if (tabCloseRegistered || !browserApi?.tabs?.onRemoved) return;
  tabCloseRegistered = true;
  browserApi.tabs.onRemoved.addListener(closedTabId => {
    for (const transfer of pending.values()) {
      if (transfer.tabId === closedTabId) {
        transfer.controller.abort(Object.assign(new Error('原标签页已关闭，无法继续读取页面媒体流'), {
          permanent: true,
          tabClosed: true,
        }));
      }
    }
  });
}

export function prepareTabDownload(job, refresh) {
  let transfer = pending.get(job.attemptId);
  if (!transfer) {
    const controller = new AbortController();
    transfer = {
      controller,
      tabId: job.stream.tabId,
      percent: 0,
      bytes: 0,
      totalBytes: 0,
      speed: 0,
      note: '正在从当前标签页读取媒体流…',
    };
    let sampledAt = performance.now();
    let sampledBytes = 0;
    pending.set(job.attemptId, transfer);
    transfer.promise = assembleTabDownload(job, controller, patch => {
      transfer.percent = patch.percent;
      transfer.bytes = patch.bytes;
      transfer.totalBytes = patch.totalBytes;
      if (patch.note) transfer.note = patch.note;
      const now = performance.now();
      if (now - sampledAt >= 350) {
        const delta = Math.max(0, patch.bytes - sampledBytes);
        const speed = (1000 * delta) / (now - sampledAt);
        transfer.speed = Math.round(transfer.speed ? (transfer.speed * 0.4 + speed * 0.6) : speed);
        sampledAt = now;
        sampledBytes = patch.bytes;
      }
      refresh();
    })
      .then(async result => {
        controller.signal.throwIfAborted();
        transfer.note = '正在封装保存至下载目录…';
        const url = await storageFileUrl('create', job.attemptId, null, result.extension, result.segmentCount, {
          storageDir: 'tab-downloads',
          partPrefix: 'chunk-',
          mimeType: result.mimeType,
        });
        if (!url?.startsWith('blob:')) throw new Error('浏览器无法保存标签页媒体文件');
        Object.assign(transfer, { url, extension: result.extension, filename: result.filename });
      })
      .catch(error => {
        transfer.error = error;
      })
      .finally(refresh);
  }
  return transfer;
}

export async function pauseTabDownload(job) {
  const transfer = pending.get(job.attemptId);
  if (!transfer) return;
  transfer.controller.abort(new DOMException('Paused by user', 'AbortError'));
  await transfer.promise.catch(() => {});
  pending.delete(job.attemptId);
  // Keep OPFS tab-downloads/parts-<attemptId> intact for resume!
}

export async function releaseTabDownload(job) {
  const transfer = pending.get(job.attemptId);
  transfer?.controller.abort();
  await transfer?.promise?.catch(() => {});
  pending.delete(job.attemptId);
  const url = job.tabUrl || transfer?.url;
  if (url) {
    await storageFileUrl('revoke', job.attemptId, url, null, 0, {
      storageDir: 'tab-downloads',
      partPrefix: 'chunk-',
    }).catch(() => {});
  }
  const directory = await hlsStorage('tab-downloads').catch(() => null);
  await directory?.removeEntry('parts-' + job.attemptId, { recursive: true }).catch(() => {});
  delete job.tabUrl;
}

export function finishTabDownload(job) {
  pending.delete(job.attemptId);
}

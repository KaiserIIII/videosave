import { browserApi, isFirefox } from './browser.mjs';
import { canSaveHls, finishHls, prepareHls, releaseHls } from './hls-download.mjs';
import { canSaveRange, finishRange, isDirectRangeKind, pauseRange, prepareRange, releaseRange } from './range-download.mjs';
import { canSaveTabDownload, finishTabDownload, isTabBoundUrlAllowed, pauseTabDownload, prepareTabDownload, registerTabDownloadGuards, releaseTabDownload } from './tab-download.mjs';
import { defaults, downloadFolder, readDownloadSettings } from './settings.mjs';

export const activeStates = ['queued', 'starting', 'processing', 'downloading', 'paused'];
export const endpointDefault = 'http://127.0.0.1:8765';

const storage = browserApi.storage.local;
const alarm = 'media-download-queue';
const MAX_AUTO_RESUME_RETRIES = 8;
const MAX_AUTO_FRESH_RESTARTS = 2;
const MAX_STALL_RECOVERIES = 6;
const STALL_IDLE_MS = 22_000;
const PROGRESS_RESET_BYTES = 256 * 1024;
const PERMANENT_BROWSER_ERRORS = new Set([
  'USER_CANCELED',
  'USER_SHUTDOWN',
  'FILE_ACCESS_DENIED',
  'FILE_NO_SPACE',
  'FILE_NAME_TOO_LONG',
  'FILE_TOO_LARGE',
  'FILE_VIRUS_INFECTED',
  'FILE_BLOCKED',
  'FILE_SECURITY_CHECK_FAILED',
  'SERVER_BAD_CONTENT',
  'SERVER_UNAUTHORIZED',
  'SERVER_FORBIDDEN',
  'SERVER_CERT_PROBLEM',
]);

// Per-host dynamic concurrency governor prevents stress-test connection storms against one CDN origin.
const hostPolicies = new Map();
let processingTimer;
let actions = Promise.resolve();
let refreshQueued = false;

function hostKeyOf(urlString) {
  try { return new URL(urlString).host.toLowerCase(); }
  catch { return ''; }
}

function getHostPolicy(host) {
  if (!host) return { limit: 3, successes: 0, disruptions: 0, cooldownUntil: 0 };
  let policy = hostPolicies.get(host);
  if (!policy) {
    if (hostPolicies.size >= 128) hostPolicies.delete(hostPolicies.keys().next().value);
    policy = { limit: 3, successes: 0, disruptions: 0, cooldownUntil: 0 };
    hostPolicies.set(host, policy);
  }
  return policy;
}

function noteHostDisruption(host) {
  if (!host) return;
  const p = getHostPolicy(host);
  p.disruptions++;
  p.successes = 0;
  p.limit = Math.max(1, p.limit - 1);
  p.cooldownUntil = Date.now() + Math.min(20_000, 3000 * p.disruptions);
}

function noteHostSuccess(host) {
  if (!host) return;
  const p = getHostPolicy(host);
  p.successes++;
  p.disruptions = Math.max(0, p.disruptions - 1);
  if (p.successes >= 2 && p.limit < 4) {
    p.limit++;
    p.successes = 0;
  }
}

function reconnectDelayMs(attempt) {
  const base = [1200, 2500, 5000, 8000, 12_000, 15_000, 20_000, 25_000][Math.min(attempt, 7)] ?? 25_000;
  return Math.round(base * (0.8 + Math.random() * 0.4));
}

function describeBrowserError(code) {
  switch (code) {
    case 'USER_CANCELED': return '浏览器已取消下载';
    case 'FILE_NO_SPACE': return '磁盘空间不足，无法继续保存';
    case 'FILE_ACCESS_DENIED': return '无权限写入下载目录';
    case 'SERVER_UNAUTHORIZED':
    case 'SERVER_FORBIDDEN': return '服务器拒绝访问（请检查登录或链接是否过期）';
    case 'SERVER_CERT_PROBLEM': return '服务器 HTTPS 证书异常';
    case 'FILE_VIRUS_INFECTED':
    case 'FILE_BLOCKED': return '下载文件被浏览器安全策略拦截';
    default: return '浏览器下载中断';
  }
}

export async function companion(connection, route, body) {
  if (!connection?.token) throw new Error('请先连接本机服务');
  if (!/^http:\/\/127\.0\.0\.1(?::\d+)?$/.test(connection.endpoint)) throw new Error('本机服务地址无效');
  const response = await fetch(connection.endpoint + route, {
    redirect:'error',
    headers:{authorization:'Bearer ' + connection.token, ...(body && {'content-type':'application/json'})},
    ...(body && {method:'POST', body:JSON.stringify(body)}),
    signal:AbortSignal.timeout(6500),
  }).catch(() => { throw new Error('本机服务未响应'); });
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error(data.error?.message || '本机服务请求失败'), {
    status:response.status,code:data.error?.code,
  });
  return data;
}

function needsProcessing(settings) {
  return settings.mode !== 'combined' ||
    settings.format !== 'auto' || settings.subtitles;
}

function browserHls(stream, settings) {
  return stream.kind === 'm3u8' && canSaveHls && !needsProcessing(settings);
}

export function usesCompanion(stream, settings, paired = false) {
  if (stream.tabBound) return false;
  if (stream.kind === 'm3u8') return paired || !browserHls(stream, settings);
  return needsProcessing(settings) || Boolean(settings.quality) || ['mpd','page'].includes(stream.kind);
}

function safeFilename(name, kind) {
  const base = name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim().slice(0, 110).replace(/[. ]+$/, '')
    .replace(/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?=\.|$)/i, '_$1');
  return (base || 'video') + '.' + kind;
}

function serial(work) {
  const next = actions.then(work, work);
  actions = next.catch(() => {});
  return next;
}

async function readState() {
  const saved = await storage.get(['downloadJobs', 'downloadSettings', 'connection', 'settingsSync']);
  return {jobs:saved.downloadJobs ?? [], settings:readDownloadSettings(saved.downloadSettings), connection:saved.connection,
    settingsSync:saved.settingsSync};
}

async function persist(jobs) {
  await storage.set({downloadJobs:jobs});
}

async function startBrowser(job, output, connection) {
  const file = output.href ? {
    url:connection.endpoint + output.href,
    filename:output.name,
    headers:[{name:'Authorization', value:'Bearer ' + connection.token}],
  } : {url:output.url || job.stream.url, filename:safeFilename(job.title, output.extension || job.stream.kind)};
  const folder = downloadFolder(job.settings.downloadFolder ?? '');
  if (folder) file.filename = folder + '/' + file.filename;
  const prompt = job.settings.conflictAction === 'prompt';
  return browserApi.downloads.download({...file, ...((job.settings.saveAs || prompt && isFirefox) && {saveAs:true}),
    conflictAction:prompt && !isFirefox ? 'prompt' : 'uniquify'});
}

async function startNative(job, connection) {
  job.files = [{id:await startBrowser(job, {}, connection)}];
  job.batch = null;
  delete job.browserRange;
  delete job.browserTab;
  delete job.unreachableSince;
  delete job.reconnectAt;
  job.reconnecting = false;
  job.percent = null;
  job.note = '';
  job.speed = job.bytes = job.totalBytes = 0;
  job.sampledAt = job.sampledBytes = 0;
  job.lastProgressAt = Date.now();
  job.lastProgressBytes = 0;
  job.state = 'downloading';
}

async function startJob(job, connection, hostActiveCount = 1) {
  if (job.stream.tabBound && canSaveTabDownload) {
    job.browserTab = true;
    delete job.browserHls;
    delete job.browserRange;
    job.processed = false;
    job.state = 'processing';
    job.note = '正在从当前标签页读取媒体流…';
    prepareTabDownload(job, refresh);
    return;
  }
  const nativeHls = browserHls(job.stream, job.settings);
  const startHls = () => {
    job.browserHls = true;
    delete job.browserRange;
    delete job.browserTab;
    job.state = 'processing';
    job.note = '正在下载 HLS 分片';
    prepareHls(job, refresh);
  };
  if (nativeHls && !connection?.token) return startHls();
  delete job.browserHls;
  delete job.browserRange;
  delete job.browserTab;
  job.processed = usesCompanion(job.stream, job.settings, Boolean(connection?.token));
  if (!job.processed) {
    if (job.settings.accelerate && connection?.token) {
      const batch = await companion(connection, '/api/queue/original', {
        url:job.stream.url, title:job.title, extension:job.stream.kind, connections:job.settings.connections, requestId:job.attemptId,
      }).catch(() => null);
      if (batch?.id) {
        job.batch = batch.id;
        job.state = 'processing';
        return;
      }
    }
    if (job.settings.accelerate && !connection?.token && canSaveRange && isDirectRangeKind(job.stream.kind)) {
      job.browserRange = true;
      job.state = 'processing';
      job.note = '正在检测多连接分段支持…';
      prepareRange(job, refresh, { hostActiveCount });
      return;
    }
    return startNative(job, connection);
  }
  const {mode, quality, audioFormat, format, subtitles, connections, fastStart} = job.settings;
  const sourceKind = ['m3u8','mpd'].includes(job.stream.kind) ? job.stream.kind : undefined;
  const batch = await companion(connection, '/api/queue', {delivery:'browser', connections, requestId:job.attemptId, items:[{
    kind:job.stream.kind === 'page' ? 'page' : 'stream', url:job.stream.url, title:job.title, mode, audioFormat, subtitles, sourceKind, fastStart,
    format:format === 'mkv' ? 'mkv' : 'mp4', ...(quality && {quality:Number(quality)}),
  }]}).catch(error => {
    if (nativeHls && (error.message === '本机服务未响应' || error.status === 401)) return null;
    throw error;
  });
  if (!batch) return startHls();
  job.batch = batch.id;
  job.state = 'processing';
}

async function transferRange(job, connection) {
  const transfer = prepareRange(job, refresh);
  if (transfer.fallbackNative) {
    finishRange(job);
    delete job.browserRange;
    await startNative(job, connection);
    return;
  }
  if (transfer.error) {
    await releaseRange(job);
    delete job.browserRange;
    // Immediately stop on access denial (401/402/403/407/410/451) or disk exhaustion without retry/bypass.
    if (transfer.error.accessDenied || transfer.error.noSpace ||
        [401, 402, 403, 407, 410, 451].includes(transfer.error.status)) {
      throw transfer.error;
    }
    // On resource-version change (200/416/ETag/Last-Modified mismatch) or transient non-auth snag,
    // OPFS partial parts are already wiped above; fall back cleanly to single-connection native download.
    await startNative(job, connection);
    return;
  }
  job.percent = transfer.percent;
  job.bytes = transfer.bytes;
  job.totalBytes = transfer.totalBytes;
  job.speed = transfer.speed;
  job.note = transfer.note || '浏览器多连接加速中';
  if (!transfer.url) return;
  job.rangeUrl = transfer.url;
  job.files = [{id:await startBrowser(job, transfer)}];
  job.state = 'downloading';
  job.percent = null;
  job.speed = 0;
  job.note = '正在保存到浏览器下载目录';
  job.lastProgressAt = Date.now();
  job.lastProgressBytes = 0;
  finishRange(job);
}

async function transferTab(job) {
  const transfer = prepareTabDownload(job, refresh);
  if (transfer.error) throw transfer.error;
  job.percent = transfer.percent;
  job.bytes = transfer.bytes;
  job.totalBytes = transfer.totalBytes;
  job.speed = transfer.speed;
  job.note = transfer.note || '正在从当前标签页读取媒体流…';
  if (!transfer.url) return;
  if (transfer.filename && (!job.title || /^(?:视频|Video|Telegram)$/i.test(job.title))) {
    let decoded = transfer.filename;
    try { decoded = decodeURIComponent(decoded); } catch {}
    const cleaned = decoded.split(/[\\/]/).pop().replace(/\.[a-z0-9]{2,5}$/i, '').trim();
    if (cleaned) job.title = cleaned;
  }
  job.tabUrl = transfer.url;
  job.files = [{id:await startBrowser(job, transfer)}];
  job.state = 'downloading';
  job.percent = null;
  job.speed = 0;
  job.note = '正在保存到浏览器下载目录';
  job.lastProgressAt = Date.now();
  job.lastProgressBytes = 0;
  finishTabDownload(job);
}

async function transferHls(job) {
  const transfer = prepareHls(job, refresh);
  if (transfer.error) throw transfer.error;
  job.percent = transfer.percent;
  job.bytes = transfer.bytes;
  job.speed = transfer.speed;
  if (!transfer.url) return;
  job.hlsUrl = transfer.url;
  job.files = [{id:await startBrowser(job, transfer)}];
  job.state = 'downloading';
  job.percent = null;
  job.speed = 0;
  job.note = '';
  finishHls(job);
}

async function transfer(job, connection, jobs) {
  const batch = await companion(connection, '/api/batch/' + job.batch);
  delete job.unreachableSince;
  const item = batch.items[0];
  if (job.stream.kind === 'page' && item.title) job.title = item.title;
  job.percent = item.percent;
  job.bytes = item.bytes || 0;
  job.totalBytes = item.totalBytes || 0;
  job.speed = item.speed || 0;
  job.note = job.processed ? {queued:'等待本机处理', resolving:'读取媒体轨道', downloading:'正在下载并处理'}[item.status] || ''
    : {queued:'等待本机下载', resolving:'检查分段下载支持', downloading:'多连接下载中'}[item.status] || '';
  if (!job.processed && (item.native || item.status === 'error')) return startNative(job, connection);
  if (item.status === 'cancelled' || item.status === 'error') {
    job.state = item.status === 'error' ? 'failed' : 'cancelled';
    job.note = item.error || '';
    return;
  }
  if (item.status !== 'done') return;
  if (!item.outputs?.length || item.outputs.some((output, idx) => output.href !==
    `/api/batch/${job.batch}/files/0/${idx}`)) throw new Error('请使用当前版本的本机服务');
  job.files ??= [];
  for (const [index, output] of item.outputs.entries()) {
    if (job.files[index]) continue;
    job.files[index] = {id:await startBrowser(job, output, connection), name:output.name};
    await persist(jobs);
  }
  job.state = 'downloading';
  job.percent = null;
  job.speed = job.bytes = job.totalBytes = 0;
  job.sampledAt = job.sampledBytes = 0;
}

function release(job, connection) {
  if (job.browserTab) return releaseTabDownload(job);
  if (job.browserHls) return releaseHls(job);
  if (job.browserRange) return releaseRange(job);
  if (job.batch) void companion(connection, `/api/batch/${job.batch}/files/0`, {}).catch(() => {});
}

async function browserProgress(job, connection) {
  const files = await Promise.all(job.files.map(async file => (await browserApi.downloads.search({id:file.id}))[0]));
  job.files.forEach((record, index) => {
    if (files[index]?.filename) record.name = files[index].filename.split(/[\\/]/).at(-1);
  });
  const total = files.reduce((sum, file) => sum + Math.max(0, file?.totalBytes || 0), 0);
  const received = files.reduce((sum, file) => sum + (file?.bytesReceived || 0), 0);
  const now = Date.now();
  const host = hostKeyOf(job.stream?.url);
  job.bytes = received;
  job.totalBytes = total;
  job.percent = total > 0 ? Math.min(100, Math.floor(received / total * 100)) : null;

  // Reset retry counters once real forward byte progress resumes cleanly.
  if (received > (job.lastProgressBytes || 0)) {
    if (received - (job.lastAutoResumeBytes || 0) >= PROGRESS_RESET_BYTES) {
      job.autoRetries = 0;
      job.stallRecoveries = 0;
    }
    job.lastProgressBytes = received;
    job.lastProgressAt = now;
  }

  const interrupted = files.find(file => file?.state === 'interrupted');
  job.canResume = files.some(file => file?.canResume);
  if ((files.some(file => !file) || interrupted) && !files.some(file => file?.state === 'in_progress')) {
    const errCode = interrupted?.error || '';
    const isPermanent = PERMANENT_BROWSER_ERRORS.has(errCode) || files.some(file => !file);
    // Automatic exponential-backoff resume when Chrome reports a recoverable network/server interruption.
    if (!isPermanent && job.canResume && (job.autoRetries || 0) < MAX_AUTO_RESUME_RETRIES) {
      if (!job.reconnectAt) {
        const attempt = job.autoRetries || 0;
        const delayMs = reconnectDelayMs(attempt);
        job.autoRetries = attempt + 1;
        job.lastAutoResumeBytes = received;
        job.reconnectAt = now + delayMs;
        job.reconnecting = true;
        job.speed = 0;
        noteHostDisruption(host);
      }
      if (now >= job.reconnectAt && (typeof navigator === 'undefined' || navigator.onLine !== false)) {
        delete job.reconnectAt;
        job.reconnecting = false;
        job.lastProgressAt = now;
        job.note = `正在自动重连续传（第 ${job.autoRetries}/${MAX_AUTO_RESUME_RETRIES} 次）…`;
        try {
          await resumeFiles(job);
          job.state = 'downloading';
          return;
        } catch {
          // Will be retried or finalized on next tick if resume threw.
        }
      } else {
        const waitSec = Math.max(1, Math.ceil(((job.reconnectAt || now) - now) / 1000));
        job.state = 'downloading';
        job.note = (typeof navigator !== 'undefined' && navigator.onLine === false)
          ? '网络已断开，恢复联网后将自动续传…'
          : `网络波动，约 ${waitSec} 秒后自动重连续传（第 ${job.autoRetries}/${MAX_AUTO_RESUME_RETRIES} 次）`;
        return;
      }
    }
    // If browser dropped a partial file at 0% on a transient network glitch, auto-restart cleanly up to 2 times.
    if (!isPermanent && !job.canResume && !job.browserHls && !job.browserRange && !job.browserTab && !job.batch &&
        (job.autoRestarts || 0) < MAX_AUTO_FRESH_RESTARTS) {
      job.autoRestarts = (job.autoRestarts || 0) + 1;
      noteHostDisruption(host);
      job.files = [];
      job.reconnecting = false;
      delete job.reconnectAt;
      job.state = 'queued';
      job.note = `连接异常，已自动重新排队（第 ${job.autoRestarts}/${MAX_AUTO_FRESH_RESTARTS} 次）`;
      return;
    }
    job.state = 'failed';
    job.reconnecting = false;
    delete job.reconnectAt;
    job.note = describeBrowserError(errCode) + (job.autoRetries ? `（已自动重连 ${job.autoRetries} 次）` : '');
    if (job.browserHls && !job.canResume) await releaseHls(job);
    if (job.browserRange && !job.canResume) await releaseRange(job);
    if (job.browserTab && !job.canResume) await releaseTabDownload(job);
    return;
  }

  job.reconnecting = false;
  delete job.reconnectAt;
  const elapsed = now - (job.sampledAt || now);
  if (!job.sampledAt || elapsed >= 750) {
    const speed = elapsed > 0 && !job.batch ? Math.max(0, (received - (job.sampledBytes || 0)) * 1000 / elapsed) : 0;
    job.speed = Math.round(speed && job.speed ? speed * .7 + job.speed * .3 : speed);
    job.sampledAt = now;
    job.sampledBytes = received;
  }

  // Active stall detection: refresh half-open 0 B/s browser sockets via pause -> resume when resumable.
  const isPaused = files.some(file => file?.paused);
  if (!isPaused && !job.batch && !job.browserHls && !job.browserRange && !job.browserTab && job.canResume &&
      files.every(file => file?.state === 'in_progress') &&
      job.lastProgressAt && now - job.lastProgressAt >= STALL_IDLE_MS &&
      (job.stallRecoveries || 0) < MAX_STALL_RECOVERIES) {
    job.stallRecoveries = (job.stallRecoveries || 0) + 1;
    job.lastProgressAt = now;
    job.note = `链路停滞，正在自动刷新连接续传（第 ${job.stallRecoveries}/${MAX_STALL_RECOVERIES} 次）…`;
    noteHostDisruption(host);
    try {
      for (const file of job.files.filter(Boolean)) {
        await browserApi.downloads.pause(file.id).catch(() => {});
      }
      await new Promise(resolve => setTimeout(resolve, 400));
      await resumeFiles(job);
    } catch {}
    job.state = 'downloading';
    return;
  }

  job.note = job.batch || job.browserRange || job.browserTab ? '正在保存到浏览器下载目录' : '';
  if (files.every(file => file?.state === 'complete')) {
    job.state = 'done';
    job.percent = 100;
    job.note = '';
    noteHostSuccess(host);
    await release(job, connection);
  } else {
    job.state = isPaused ? 'paused' : 'downloading';
  }
}

function refresh() {
  if (refreshQueued) return;
  refreshQueued = true;
  void serial(async () => {
    refreshQueued = false;
    await tick(await readState());
  }).catch(() => {});
}

function updateProcessingTimer(jobs, delay) {
  const needsTick = jobs.some(job =>
    job.state === 'processing' ||
    job.state === 'downloading' ||
    job.reconnecting ||
    (job.state === 'queued' && jobs.some(other => ['starting', 'processing', 'downloading'].includes(other.state))),
  );
  if (!needsTick) {
    clearTimeout(processingTimer);
    processingTimer = undefined;
  } else if (processingTimer === undefined) {
    // Poll actively while processing, reconnecting, or monitoring active browser downloads for stalls.
    processingTimer = setTimeout(() => {
      processingTimer = undefined;
      void refresh();
    }, delay);
  }
}

async function tick(state) {
  const {jobs, settings, connection} = state;
  const before = JSON.stringify(jobs);
  let processingDelay = 750;
  await Promise.all(jobs.filter(job => ['processing', 'downloading', 'paused'].includes(job.state)).map(async job => {
    try {
      if (job.state === 'processing') {
        if (job.browserTab) await transferTab(job);
        else if (job.browserHls) await transferHls(job);
        else if (job.browserRange) await transferRange(job, connection);
        else await transfer(job, connection, jobs);
      }
      if (['downloading', 'paused'].includes(job.state) && job.files?.length) {
        await browserProgress(job, connection);
      }
    } catch (error) {
      job.note = error.message;
      if (job.browserTab) {
        await releaseTabDownload(job);
        job.state = 'failed';
        return;
      }
      if (job.browserHls) {
        await releaseHls(job);
        job.state = 'failed';
        return;
      }
      if (job.browserRange) {
        await releaseRange(job);
        job.state = 'failed';
        return;
      }
      const serviceUnavailable = !error.status && /未响应|请先连接/.test(error.message);
      if (job.state === 'processing' && !job.processed && !job.files?.some(Boolean) &&
          (serviceUnavailable || [401, 404].includes(error.status))) {
        if (serviceUnavailable && connection?.token) {
          job.unreachableSince ??= Date.now();
          if (Date.now() - job.unreachableSince < 15000) {
            processingDelay = 4000;
            return;
          }
        }
        try { await startNative(job, connection); }
        catch (fallbackError) { job.note = fallbackError.message; job.state = 'failed'; }
        return;
      }
      if (job.state === 'processing' && serviceUnavailable) {
        processingDelay = 4000;
        return;
      }
      if (error.status === 404) job.expired = true;
      job.state = 'failed';
    }
  }));
  // Persist the current state before assigning more browser downloads.
  if (JSON.stringify(jobs) !== before) await persist(jobs);
  const activeJobs = jobs.filter(job => ['starting', 'processing', 'downloading', 'paused'].includes(job.state));
  const activeByHost = new Map();
  for (const j of activeJobs) {
    const h = hostKeyOf(j.stream?.url);
    if (h) activeByHost.set(h, (activeByHost.get(h) || 0) + 1);
  }
  let available = Math.max(0, settings.concurrency - activeJobs.length);
  const queued = jobs.filter(job => job.state === 'queued').reverse();
  const now = Date.now();
  while (available > 0 && queued.length) {
    // Dynamic per-host link distribution: avoid flooding a single CDN host while keeping other hosts running.
    const starting = [];
    for (let i = 0; i < queued.length && starting.length < available; ) {
      const candidate = queued[i];
      const host = hostKeyOf(candidate.stream?.url);
      const policy = getHostPolicy(host);
      const currentOnHost = activeByHost.get(host) || 0;
      const hostCap = Math.min(settings.concurrency, policy.limit);
      if (host && (currentOnHost >= hostCap || (policy.cooldownUntil > now && currentOnHost >= 1))) {
        i++;
        continue;
      }
      queued.splice(i, 1);
      starting.push(candidate);
      if (host) activeByHost.set(host, currentOnHost + 1);
    }
    if (!starting.length) break;
    for (const job of starting) {
      job.state = 'starting';
      if (!job.batch && !job.resumePending) job.attemptId = crypto.randomUUID();
    }
    await persist(jobs);
    const started = await Promise.all(starting.map(async job => {
      try {
        if (job.resumePending) {
          await resumeFiles(job);
          job.resumePending = false;
          job.reconnecting = false;
          delete job.reconnectAt;
          job.lastProgressAt = Date.now();
          job.state = 'downloading';
        } else if (job.batch) {
          job.state = 'processing';
        } else {
          const host = hostKeyOf(job.stream?.url);
          await startJob(job, connection, activeByHost.get(host) || 1);
        }
        return 1;
      } catch (error) {
        job.state = 'failed';
        job.note = error.message;
        return 0;
      }
    }));
    available -= started.reduce((total, count) => total + count, 0);
    await persist(jobs);
  }
  const hasReconnecting = jobs.some(job => job.reconnecting);
  const hasOnlyDownloading = !jobs.some(job => job.state === 'processing') && !hasReconnecting;
  updateProcessingTimer(jobs, hasReconnecting ? 1000 : hasOnlyDownloading ? 2500 : processingDelay);
  if (jobs.some(job => activeStates.includes(job.state))) {
    if (!await browserApi.alarms.get(alarm)) await browserApi.alarms.create(alarm, {periodInMinutes:0.5});
  } else {
    await browserApi.alarms.clear(alarm);
  }
  return jobs;
}

async function mutate({action, id, streams, settings}, state, remote) {
  const {jobs, connection} = state;
  if (action === 'settings') {
    const next = readDownloadSettings(settings);
    state.settings = {...next, downloadFolder:downloadFolder(next.downloadFolder)};
    await storage.set({downloadSettings:state.settings});
  }
  if (action === 'sync-settings') {
    if (remote && state.settingsSync && connection?.token &&
        Object.entries(remote).some(([key,value]) => Object.hasOwn(defaults,key) && !Object.is(value,state.settings[key]))) {
      const patch = Object.fromEntries(Object.entries(remote).filter(([key]) => key !== 'concurrencyVersion' && Object.hasOwn(defaults,key)));
      state.settings = readDownloadSettings({...state.settings, ...patch});
      state.settings.downloadFolder = downloadFolder(state.settings.downloadFolder);
      await storage.set({downloadSettings:state.settings});
    }
    return jobs;
  }
    if (action === 'clear') {
    for (let index = jobs.length - 1; index >= 0; index--) {
      if (!activeStates.includes(jobs[index].state)) {
        if (jobs[index].browserTab) await releaseTabDownload(jobs[index]);
        if (jobs[index].browserHls) await releaseHls(jobs[index]);
        if (jobs[index].browserRange) await releaseRange(jobs[index]);
        jobs.splice(index, 1);
      }
    }
    await persist(jobs);
  }
  if (action === 'enqueue') {
    for (const stream of streams) {
      const jobSettings = {...state.settings, ...stream.options};
      if (!/^(?:mp4|webm|mkv|mov|m4v|ogv|avi|m3u8|mpd|ts|mp3|m4a|ogg|wav|flac|page)$/.test(stream.kind)) {
        throw new Error('不支持此媒体格式');
      }
      const isTabBound = Boolean(stream.tabBound && Number.isSafeInteger(stream.tabId) && isTabBoundUrlAllowed(stream.url, stream.tabOrigin));
      if (!isTabBound && !/^https?:$/.test(new URL(stream.url).protocol)) throw new Error('媒体地址必须使用 HTTP(S)');
      const storedStream = isTabBound
        ? {
          url: stream.url,
          kind: stream.kind,
          tabBound: true,
          tabId: stream.tabId,
          ...(Number.isSafeInteger(stream.frameId) && { frameId: stream.frameId }),
          tabOrigin: stream.tabOrigin,
          ...(stream.blobVerified && { blobVerified: true }),
        }
        : { url: stream.url, kind: stream.kind };
      const processed = usesCompanion(storedStream, jobSettings, Boolean(connection?.token));
      if (processed && !connection?.token) throw new Error('请先连接本机服务');
      jobs.unshift({id:crypto.randomUUID(), stream:storedStream,
        title:stream.title?.trim() || (stream.kind === 'page' ? '' : '视频'), settings:jobSettings, processed, state:'queued', percent:null});
    }
    const completed = jobs.filter(job => !activeStates.includes(job.state));
    if (completed.length > 60) {
      const removed = completed.slice(60);
      await Promise.all(removed.filter(job => job.browserTab && job.tabUrl).map(releaseTabDownload));
      await Promise.all(removed.filter(job => job.browserHls && job.hlsUrl).map(releaseHls));
      await Promise.all(removed.filter(job => job.browserRange && job.rangeUrl).map(releaseRange));
      jobs.splice(0, jobs.length, ...jobs.filter(job => !removed.includes(job)));
    }
    await persist(jobs);
  }
  const job = jobs.find(entry => entry.id === id);
  if (job && action === 'cancel') {
    await Promise.all(job.files?.filter(Boolean).map(file => browserApi.downloads.cancel(file.id).catch(() => {})) ?? []);
    if (job.batch) await companion(connection, '/api/cancel', {id:job.batch}).catch(() => {});
    await release(job, connection);
    job.state = 'cancelled';
    job.reconnecting = false;
    delete job.reconnectAt;
    job.note = '';
    await persist(jobs);
  }
  if (job && action === 'retry' && ['failed', 'cancelled'].includes(job.state)) {
    const previous = job.files ?? [];
    const records = await Promise.all(previous.map(async file => file ? (await browserApi.downloads.search({id:file.id}))[0] : null));
    if (job.state === 'failed' && job.batch && !job.expired && records.some(record =>
      ['complete', 'in_progress'].includes(record?.state))) {
      job.files = previous.map((file, index) => ['complete', 'in_progress'].includes(records[index]?.state) ? file : null);
    } else {
      await release(job, connection);
      for (const file of records) {
        if (file?.state === 'in_progress') await browserApi.downloads.cancel(file.id).catch(() => {});
      }
      Object.assign(job, {batch:null, files:[], bytes:0, totalBytes:0, speed:0, sampledAt:0, sampledBytes:0});
    }
    Object.assign(job, {
      state:'queued', percent:null, note:'', canResume:false, expired:false, resumePending:false,
      autoRetries:0, autoRestarts:0, stallRecoveries:0, reconnecting:false, reconnectAt:undefined,
    });
    await persist(jobs);
  }
  if (job && ['pause', 'resume'].includes(action)) {
    if (action === 'resume' && job.browserTab && !job.files?.length) {
      job.canResume = false;
      job.reconnecting = false;
      delete job.reconnectAt;
      job.state = 'processing';
      job.note = '正在从校验断点继续读取页面媒体流…';
      prepareTabDownload(job, refresh);
    } else if (action === 'resume' && job.browserRange && !job.files?.length) {
      job.canResume = false;
      job.reconnecting = false;
      delete job.reconnectAt;
      job.state = 'processing';
      job.note = '正在恢复多连接断点续传…';
      prepareRange(job, refresh);
    } else if (action === 'resume' && job.state === 'failed') {
      Object.assign(job, {state:'queued', resumePending:true, autoRetries:0, stallRecoveries:0, reconnecting:false, reconnectAt:undefined});
    } else if (action === 'resume') {
      await resumeFiles(job);
      job.reconnecting = false;
      delete job.reconnectAt;
      job.lastProgressAt = Date.now();
      job.state = 'downloading';
    } else if (job.browserTab && job.state === 'processing') {
      await pauseTabDownload(job);
      job.reconnecting = false;
      delete job.reconnectAt;
      job.speed = 0;
      job.canResume = true;
      job.state = 'paused';
      job.note = '已暂停（已缓存分段，继续时断点续传）';
    } else if (job.browserRange && job.state === 'processing') {
      await pauseRange(job);
      job.reconnecting = false;
      delete job.reconnectAt;
      job.speed = 0;
      job.canResume = true;
      job.state = 'paused';
      job.note = '已暂停（已缓存分段，继续时断点续传）';
    } else {
      await Promise.all((job.files ?? []).filter(Boolean).map(async file => {
        const [current] = await browserApi.downloads.search({id:file.id});
        if (current?.state === 'in_progress' && !current.paused) await browserApi.downloads.pause(file.id);
      }));
      job.reconnecting = false;
      delete job.reconnectAt;
      job.state = 'paused';
    }
    await persist(jobs);
  }
  return tick(state);
}

async function resumeFiles(job) {
  await Promise.all(job.files.filter(Boolean).map(async file => {
    const [current] = await browserApi.downloads.search({id:file.id});
    if (current?.canResume) await browserApi.downloads.resume(file.id);
  }));
}

export function registerDownloads() {
  registerTabDownloadGuards();
  browserApi.runtime.onStartup.addListener(() => void serial(async () => {
    const state = await readState();
    for (const job of state.jobs) {
      if (job.state === 'starting') {
        job.state = 'failed';
        job.note = '浏览器已重启，请检查下载记录后重试';
      } else if (job.browserTab && ['processing', 'downloading', 'paused'].includes(job.state)) {
        // Tab-bound Service Worker / blob streams cannot survive a browser restart.
        await releaseTabDownload(job);
        job.files = [];
        job.state = 'failed';
        job.note = '浏览器已重启，请在原页面重新播放视频后下载';
      } else if (job.state === 'downloading' && job.rangeUrl) {
        // Blob URLs do not survive a full browser restart; re-enter OPFS checkpoint recovery cleanly.
        delete job.rangeUrl;
        job.files = [];
        job.state = 'processing';
        job.note = '浏览器已重启，正在从校验断点恢复…';
      }
    }
    await persist(state.jobs);
    await tick(state);
  }).catch(() => {}));
  browserApi.alarms.onAlarm.addListener(event => { if (event.name === alarm) void refresh(); });
  browserApi.downloads.onChanged.addListener(event => {
    if (event.state || event.paused || event.error) void refresh();
  });
  if (typeof globalThis.addEventListener === 'function') {
    globalThis.addEventListener('online', () => void refresh());
  }
  browserApi.runtime.onMessage.addListener((message, sender, reply) => {
    if (message?.scope !== 'media-downloads' || sender.id !== browserApi.runtime.id || sender.tab && !sender.url?.startsWith(browserApi.runtime.getURL(''))) return;
    const handle = async () => {
      if (message.action !== 'sync-settings') return serial(async () => mutate(message, await readState()));
      const {settingsSync,connection} = await readState();
      if (!settingsSync || !connection?.token) return (await readState()).jobs;
      const {settings} = await companion(connection, '/api/browser-settings');
      return serial(async () => {
        const state = await readState();
        if (state.connection?.endpoint !== connection.endpoint || state.connection?.token !== connection.token) return state.jobs;
        return mutate(message, state, settings);
      });
    };
    handle()
      .then(jobs => reply({jobs}), error => reply({error:error.message}));
    return true;
  });
  void refresh();
}

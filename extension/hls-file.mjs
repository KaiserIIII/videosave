import { browserApi } from './browser.mjs';
import { storageBlobUrl } from './hls-download.mjs';

const allowedDirs = new Set(['hls-downloads', 'range-downloads', 'tab-downloads']);
const allowedPrefixes = new Set(['segment-', 'chunk-']);

browserApi.runtime.onMessage.addListener((message, sender, reply) => {
  if (message?.scope !== 'hls-file-url' || sender.id !== browserApi.runtime.id || sender.tab ||
      !['create', 'revoke'].includes(message.action) || !/^[0-9a-f-]{36}$/.test(message.key)) return;
  if (message.action === 'create' && (!Number.isSafeInteger(message.segmentCount) || message.segmentCount < 1)) return;
  const storageDir = allowedDirs.has(message.storageDir) ? message.storageDir : 'hls-downloads';
  const partPrefix = allowedPrefixes.has(message.partPrefix) ? message.partPrefix : 'segment-';
  storageBlobUrl(message.action, message.key, message.url, message.extension, message.segmentCount, {
    storageDir,
    partPrefix,
    mimeType: message.mimeType,
  })
    .then(url => reply({ url }), error => reply({ error: error.message }));
  return true;
});

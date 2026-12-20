
import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { classify, mediaResponseSize, pageStreams, pickStreams, selectPageStream, sourceTitle } from '../extension/media.mjs';
import { downloadFolder, readDownloadSettings } from '../extension/settings.mjs';
import { queryMp4Metadata } from '../extension/media-metadata.mjs';
import { setTimeout as sleep } from 'node:timers/promises';

import { createTestSandbox } from './test-sandbox.mjs';

const sandbox = await createTestSandbox('media-test');
const restoreEnv = sandbox.applyProcessEnv();
test.after(async () => {
  restoreEnv();
  await sandbox.cleanup();
});
const { queue, queueOriginal, cancel, progress, waitForBatch } = await import('../tools/media-downloads.mjs');

test('reads an MP4 title at the end of a file without fetching the video payload', async () => {
  const atom = (type, ...parts) => {
    const header = Buffer.alloc(8);
    header.writeUInt32BE(8 + parts.reduce((size, part) => size + part.length, 0));
    header.write(type, 4, 'latin1');
    return Buffer.concat([header, ...parts]);
  };
  const title = atom('data', Buffer.from([0,0,0,1,0,0,0,0]), Buffer.from('远山 · Festival Cut'));
  const moov = atom('moov', atom('udta', atom('meta', Buffer.alloc(4), atom('ilst', atom('\u00a9nam', title)))));
  const body = Buffer.concat([atom('ftyp', Buffer.from('isom')), atom('mdat', Buffer.alloc(1024 * 1024)), moov]);
  const requests = [];
  const server = createServer((request, response) => {
    const match = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range);
    if (!match || request.url === '/no-range') {
      response.writeHead(200, {'content-length':body.length}).flushHeaders();
      return;
    }
    const start = Number(match[1]);
    const end = Math.min(Number(match[2]), body.length - 1);
    requests.push([start,end]);
    response.writeHead(206, {'content-range':`bytes ${start}-${end}/${body.length}`});
    response.end(body.subarray(start, end + 1));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.deepEqual(await queryMp4Metadata(base + '/video.mp4'), {title:'远山 · Festival Cut', size:body.length});
    assert.equal(requests.length, 2);
    assert.ok(requests[0][1] < 16 * 1024);
    assert.equal(requests[1][0], body.length - moov.length);
    assert.equal(await queryMp4Metadata(base + '/no-range'), null);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('discovers extensionless DASH and video, ignores segments and unrelated responses', () => {
  assert.equal(classify('https://cdn.example/manifest?id=1', 'application/dash+xml'), 'mpd');
  assert.equal(classify('https://cdn.example/play', 'video/webm'), 'webm');
  assert.equal(classify('https://cdn.example/watch?id=4', 'text/html'), null);
  assert.equal(classify('https://cdn.example/segment.m4s', 'video/mp4'), null);
  assert.equal(classify('https://cdn.example/init.mp4', 'video/mp4'), null);
  assert.equal(classify('https://cdn.example/video.mp4', 'text/html'), null);
});
test('combines markup and request metadata and prioritizes playlists', () => {
  const result = pickStreams([
    { url: 'https://cdn.example/movie.mp4' },
    { url: 'https://cdn.example/movie.mp4', mime: 'video/mp4', width: 640 },
    { url: 'https://cdn.example/master', mime: 'application/vnd.apple.mpegurl' },
    { url: 'blob:https://cdn.example/z', mediaElement: true },
  ]);
  assert.deepEqual(result.map(row => row.kind), ['m3u8', 'mp4']);
  assert.equal(result[1].width, 640);
});
test('drops known non-video responses despite a video-looking URL', () => {
  assert.equal(classify('https://cdn.example/asset.mp4', 'application/json'), null);
  assert.equal(classify('https://cdn.example/dub.mp4', 'audio/mp4'), null);
  assert.equal(classify('https://cdn.example/player/init_0.m4v', 'video/mp4'), null);
  assert.equal(classify('https://cdn.example/video', 'video/iso.segment'), null);
  const url = 'https://cdn.example/asset.mp4';
  assert.deepEqual(pageStreams([{frameId:0,result:{candidates:[{url}]}}],
    [{frameId:0,url,mime:'application/json'}]), []);
});
const sizeCases = JSON.parse(await readFile(new URL('./fixtures/response-sizes.json', import.meta.url), 'utf8'));
assert.ok(Array.isArray(sizeCases) && sizeCases.length > 0);
assert.equal(new Set(sizeCases.map(row => row.name)).size, sizeCases.length, 'Use distinct case names');
for (const { name, status, headers, expected } of sizeCases) {
  test('response size: ' + name, () => {
    assert.ok(typeof name === 'string' && name.trim() && Number.isInteger(status));
    assert.ok(expected === null || (Number.isSafeInteger(expected) && expected > 0));
    for (const [key, value] of Object.entries(headers)) {
      assert.ok(['content-length', 'content-range', 'content-encoding'].includes(key), key);
      assert.equal(typeof value, 'string');
    }
    const size = mediaResponseSize('mp4', status, key => headers[key]);
    assert.equal(size, expected === null ? undefined : expected);
  });
}

test('uses the total byte range for partial video and never counts a playlist as a video file', () => {
  const url = 'https://cdn.example/video.mp4';
  assert.equal(mediaResponseSize('mp4', 206, name => ({'content-length':'42','content-range':'bytes 0-41/1048576'})[name]), 1048576);
  assert.equal(mediaResponseSize('mp4', 206, name => ({'content-length':'42'})[name]), undefined);
  assert.equal(mediaResponseSize('m3u8', 200, name => ({'content-length':'42'})[name]), undefined);
  assert.equal(mediaResponseSize('mp4', 200, name => ({'content-length':'42','content-encoding':'gzip'})[name]), undefined);
  const rows = pageStreams([{frameId:0,result:{candidates:[{url,mediaElement:true,title:'测试'}]}}],
    [{url,mime:'video/mp4',frameId:0,size:1048576}]);
  assert.equal(rows[0].size, 1048576);
});
test('prefers the actual player and suppresses noise without discarding a separate verified player', () => {
  const frames = [{frameId:0,result:{candidates:[
    {url:'https://cdn.example/film.mp4', mediaElement:true, title:'实际片名'},
    {url:'https://cdn.example/preview.mp4', mediaElement:true, title:'独立播放的短片'},
  ]}}];
  const result = pageStreams(frames, [
    {frameId:0,url:'https://cdn.example/storyboard/preview.mp4',mime:'video/mp4'},
    {frameId:0,url:'https://cdn.example/ads/spot.m3u8'},
    {frameId:0,url:'https://cdn.example/film.mp4',mime:'video/mp4'},
  ]);
  assert.deepEqual(result.map(({title}) => title), ['实际片名','独立播放的短片']);
});
test('drops a positively identified preroll even when its URL also appears in network observations', () => {
  const film = 'https://cdn.example/123.mp4';
  const preroll = 'https://different-cdn.example/456.mp4';
  const frames = [{frameId:0,result:{playerCount:1, excludedMedia:[preroll],
    pageMetadata:{videoTitle:'页面正片'}, candidates:[{url:film,mediaElement:true,currentSource:true},{url:preroll}]}}];
  const result = pageStreams(frames, [
    {frameId:0,url:preroll,mime:'video/mp4',width:1920},
    {frameId:0,url:film,mime:'video/mp4',width:600},
  ]);
  assert.deepEqual(result.map(({url,title,recommended}) => ({url,title,recommended})), [
    {url:film,title:'页面正片',recommended:true},
  ]);
});
test('recommends a uniquely active player without treating separate videos as alternatives', () => {
  const film = 'https://cdn.example/film.mp4';
  const clip = 'https://cdn.example/clip.mp4';
  const results = (playing = false) => pageStreams([{frameId:0,result:{playerCount:2,candidates:[
    {url:film,mediaElement:true,playerIndex:0,playing},
    {url:clip,mediaElement:true,playerIndex:1},
  ]}}], []);
  assert.equal(results().some(row=>row.recommended), false);
  assert.deepEqual(results(true).filter(row=>row.recommended).map(row=>row.url), [film]);
});
test('orders separate players by duration and places unknown durations last', () => {
  const candidates = [
    {url:'https://cdn.example/clip.mp4', mediaElement:true, playerIndex:0, playing:true, duration:5},
    {url:'https://cdn.example/unknown.mp4', mediaElement:true, playerIndex:1},
    {url:'https://cdn.example/film.mp4', mediaElement:true, playerIndex:2, duration:120},
  ];
  assert.deepEqual(pageStreams([{frameId:0,result:{playerCount:3,candidates}}], []).map(row => row.url),
    [candidates[2].url, candidates[0].url, candidates[1].url]);
});
test('keeps automatic selection ambiguous for similar or unknown player durations', () => {
  const movie = {url:'https://cdn.example/film.mp4', duration:120, discoveredBy:'player'};
  const other = {url:'https://cdn.example/other.mp4', duration:114, discoveredBy:'player', recommended:true};
  const alternate = {url:'https://cdn.example/film-hd.mp4', duration:120, discoveredBy:'player', currentSource:false};
  assert.deepEqual(selectPageStream([movie, other, alternate]), {status:'ambiguous'});
  assert.deepEqual(selectPageStream([movie, {...other, duration:null}]), {status:'ambiguous'});
  assert.deepEqual(selectPageStream([movie, alternate]), {status:'selected',url:movie.url,reason:'only-candidate'});
});
test('uses a master playlist for an opaque player and hides its observed renditions', () => {
  const frames = [{frameId:0,result:{candidates:[],opaquePlayer:{title:'电影名称',duration:80}}}];
  const result = pageStreams(frames, ['master.m3u8','720p/index.m3u8','1080p/index.m3u8'].map(path =>
    ({frameId:0,url:`https://cdn.example/movie/${path}`,mime:'application/vnd.apple.mpegurl'})));
  assert.deepEqual(result.map(({url,title,duration}) => [url,title,duration]),
    [['https://cdn.example/movie/master.m3u8','电影名称',80]]);
});
test('shows the active source once and keeps alternate encodings for the same player', () => {
  const frames = [{frameId:0,result:{candidates:[
    {url:'https://cdn.example/film.webm',mediaElement:true,playerIndex:0},
    {url:'https://cdn.example/film.mp4',mediaElement:true,playerIndex:0,currentSource:true},
    {url:'https://cdn.example/second.mp4',mediaElement:true,playerIndex:1,currentSource:true},
  ]}}];
  const rows = pageStreams(frames, []);
  assert.deepEqual(rows.map(row => row.url), ['https://cdn.example/film.mp4','https://cdn.example/second.mp4']);
  assert.deepEqual(rows[0].alternates.map(row => row.url), ['https://cdn.example/film.webm']);
});
test('recovers a meaningful title from the response or the embedding page', () => {
  assert.equal(sourceTitle({url:'https://cdn.example/123.mp4',filename:'%E6%98%A5%E5%A4%A9.mp4'}), '春天');
  assert.equal(sourceTitle({url:'https://cdn.example/a9b03fda-8c64-4a6a-a7ee-167f05ada507.mp4'}), '');
  const result = pageStreams([
    {frameId:0,result:{playerCount:0,candidates:[],pageMetadata:{videoTitle:'夜间列车'}}},
    {frameId:3,result:{playerCount:1,candidates:[{url:'https://cdn.example/123.mp4',mediaElement:true,title:'Embed player'}]}},
  ], []);
  assert.equal(result[0].title, '夜间列车');
});
test('uses an opaque player’s metadata only for a single playlist from the same frame', () => {
  const player = {title: '示例节目', duration: 95};
  const frames = [{frameId: 2, result: {opaquePlayer: player, candidates: []}}];
  const playlist = {frameId: 2, url: 'https://cdn.example/watch', mime: 'application/vnd.apple.mpegurl'};
  const sibling = {frameId: 3, url: 'https://cdn.example/other.m3u8'};
  const matched = pageStreams(frames, [playlist, sibling]);
  assert.deepEqual(matched.map(({title, duration}) => ({title, duration})),
    [player, {title: undefined, duration: undefined}]);

  const ambiguous = pageStreams(frames, [playlist, {...sibling, frameId: 2}]);
  assert.ok(ambiguous.every(stream => stream.duration === undefined));
});
test('a cancelled batch can be queued again with the same options', async () => {
  const input = { items: [{kind:'stream', url:'http://127.0.0.1:1/missing.mp4'}] };
  const first = queue(input);
  assert.equal(queue(input).id, first.id);
  cancel(first.id);
  for (let i=0; i<50 && progress(first.id).status !== 'cancelled'; i++) await sleep(50);
  assert.equal(progress(first.id).status, 'cancelled');
  const retry = queue(input);
  assert.notEqual(retry.id, first.id);
  cancel(retry.id);
  assert.equal((await waitForBatch({id:retry.id})).status, 'cancelled');
});

test('rejects unsupported media options and invalid download concurrency', () => {
  const video = {kind:'stream', url:'http://127.0.0.1:1/missing.mp4'};
  assert.throws(() => queue({items:[{...video, mode:'typo'}]}), {code:'INVALID_MODE'});
  assert.throws(() => queue({items:[{...video, quality:-1}]}), {code:'INVALID_QUALITY'});
  for (const concurrency of [0, 65, 2.5, '24']) {
    assert.throws(() => queue({items:[video], concurrency}), {code:'INVALID_CONCURRENCY'});
  }
});

test('upgrades the former default and preserves explicitly configured queue limits', () => {
  assert.equal(readDownloadSettings().concurrency, 24);
  assert.equal(readDownloadSettings({concurrency:2}).concurrency, 24);
  assert.equal(readDownloadSettings({concurrency:10, concurrencyVersion:1}).concurrency, 24);
  assert.equal(readDownloadSettings({concurrency:10, concurrencyVersion:2}).concurrency, 10);
  assert.equal(readDownloadSettings({concurrency:1}).concurrency, 1);
  assert.equal(readDownloadSettings({concurrency:2, concurrencyVersion:1}).concurrency, 2);
  assert.equal(readDownloadSettings({concurrency:24, concurrencyVersion:1}).concurrency, 24);
});

test('accepts nested download folders and rejects absolute paths and Windows device names', () => {
  assert.equal(downloadFolder(' 视频\\教程 '), '视频/教程');
  assert.equal(downloadFolder(''), '');
  for (const folder of ['C:\\Downloads', '\\\\server\\share', '/', '../video', 'video//', 'video/NUL.mp4', 'video/a.']) {
    assert.throws(() => downloadFolder(folder), /浏览器下载目录/);
  }
});

test('runs 24 default companion downloads and accepts a 64-task batch', async () => {
  let inFlight = 0;
  let peak = 0;
  const server = createServer((_req, res) => {
    peak = Math.max(peak, ++inFlight);
    res.once('close', () => inFlight--);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const created = [];
  try {
    const items = Array.from({length:64}, (_, index) =>
      ({kind:'stream', url:`http://127.0.0.1:${server.address().port}/${index}.mp4`}));
    const low = queue({items, concurrency:1});
    created.push(low.id);
    for (let index = 0; peak === 0 && index < 100; index++) await sleep(15);
    assert.equal(peak, 1);
    assert.equal(progress(low.id).items.filter(item => item.status === 'queued').length, 63);
    cancel(low.id);
    for (let index = 0; (inFlight || progress(low.id).status !== 'cancelled') && index < 100; index++) await sleep(15);
    assert.equal(progress(low.id).status, 'cancelled');
    assert.equal(inFlight, 0);
    peak = 0;

    const batch = queue({items});
    created.push(batch.id);
    for (let index = 0; peak < 24 && index < 100; index++) await sleep(15);
    assert.equal(peak, 24);
    assert.equal(progress(batch.id).items.filter(item => item.status === 'queued').length, 40);
    cancel(batch.id);
    for (let index = 0; (inFlight || progress(batch.id).status !== 'cancelled') && index < 100; index++) await sleep(15);
    assert.equal(progress(batch.id).status, 'cancelled');
    assert.equal(inFlight, 0);
    peak = 0;

    for (let index = 0; index < 24; index++) {
      const url = `http://127.0.0.1:${server.address().port}/${index}.mp4`;
      created.push(queueOriginal({url, extension:'mp4'}).id);
    }
    for (let index = 0; peak < 24 && index < 100; index++) await sleep(15);
    assert.equal(peak, 24);
    created.forEach(cancel);
    for (let index = 0; created.some(id => progress(id).status !== 'cancelled') && index < 100; index++) {
      await sleep(15);
    }
    assert.ok(created.every(id => progress(id).items[0].status === 'cancelled'));

    const maximum = queue({items, concurrency:64});
    created.push(maximum.id);
    for (let index = 0; peak < 64 && index < 100; index++) await sleep(15);
    assert.equal(peak, 64);
    cancel(maximum.id);
  } finally {
    created.forEach(cancel);
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await Promise.all(created.map(id => waitForBatch({id,timeoutMs:5_000})));
  }
});

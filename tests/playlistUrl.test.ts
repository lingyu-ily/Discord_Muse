import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeInputUrl, buildTrackKey } from '../src/audio/playlistUrl.js';

test('detects YouTube watch URL with &list= as playlist with single video', () => {
  const res = analyzeInputUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=RDdQw4w9WgXcQ&index=2');
  assert.equal(res.isUrl, true);
  assert.equal(res.isPlaylist, true);
  assert.equal(res.hasSingleVideo, true);
  assert.equal(res.videoId, 'dQw4w9WgXcQ');
  assert.equal(res.listId, 'RDdQw4w9WgXcQ');
  assert.equal(res.singleVideoUrl, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  assert.equal(res.source, 'youtube');
});

test('detects pure YouTube playlist URL without videoId', () => {
  const res = analyzeInputUrl('https://www.youtube.com/playlist?list=PL1234567890');
  assert.equal(res.isUrl, true);
  assert.equal(res.isPlaylist, true);
  assert.equal(res.hasSingleVideo, false);
  assert.equal(res.videoId, null);
  assert.equal(res.listId, 'PL1234567890');
});

test('detects YouTube Music watch URL with &list=', () => {
  const res = analyzeInputUrl('https://music.youtube.com/watch?v=abc123XYZ&list=OLAK5uy_test');
  assert.equal(res.isPlaylist, true);
  assert.equal(res.videoId, 'abc123XYZ');
  assert.equal(res.listId, 'OLAK5uy_test');
});

test('detects regular single YouTube video without list param', () => {
  const res = analyzeInputUrl('https://youtu.be/dQw4w9WgXcQ');
  assert.equal(res.isUrl, true);
  assert.equal(res.isPlaylist, false);
  assert.equal(res.hasSingleVideo, true);
  assert.equal(res.videoId, 'dQw4w9WgXcQ');
});

test('detects SoundCloud set as playlist and plain search as non-URL', () => {
  const sc = analyzeInputUrl('https://soundcloud.com/artist/sets/chill-mix');
  assert.equal(sc.isPlaylist, true);
  assert.equal(sc.source, 'soundcloud');

  const query = analyzeInputUrl('夜に駆ける YOASOBI');
  assert.equal(query.isUrl, false);
  assert.equal(query.isPlaylist, false);
  assert.equal(query.source, 'search');
});

test('buildTrackKey canonicalizes YouTube video IDs identically across URL variants', () => {
  const k1 = buildTrackKey('https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=RD123');
  const k2 = buildTrackKey('https://youtu.be/dQw4w9WgXcQ');
  assert.equal(k1, 'yt_dQw4w9WgXcQ');
  assert.equal(k1, k2);
});

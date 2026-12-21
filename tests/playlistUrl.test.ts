import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeInputUrl, buildTrackKey, toSpotifyUri } from '../src/audio/playlistUrl.js';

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

test('detects Spotify track, album, playlist, artist, URI, locale prefix, and short links', () => {
  const track = analyzeInputUrl('https://open.spotify.com/intl-zh/track/4cOdK2wGLETKBW3PvgPWqT?si=abc123');
  assert.equal(track.isUrl, true);
  assert.equal(track.isPlaylist, false);
  assert.equal(track.hasSingleVideo, true);
  assert.equal(track.source, 'spotify');
  assert.equal(track.spotifyType, 'track');
  assert.equal(track.videoId, '4cOdK2wGLETKBW3PvgPWqT');
  assert.equal(track.normalizedUrl, 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT');
  assert.equal(toSpotifyUri('https://open.spotify.com/intl-zh/track/4cOdK2wGLETKBW3PvgPWqT'), 'spotify:track:4cOdK2wGLETKBW3PvgPWqT');

  const uri = analyzeInputUrl('spotify:track:4cOdK2wGLETKBW3PvgPWqT');
  assert.equal(uri.source, 'spotify');
  assert.equal(uri.videoId, '4cOdK2wGLETKBW3PvgPWqT');
  assert.equal(buildTrackKey('spotify:track:4cOdK2wGLETKBW3PvgPWqT'), 'sp_4cOdK2wGLETKBW3PvgPWqT');
  assert.equal(
    buildTrackKey('https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT?si=xyz'),
    'sp_4cOdK2wGLETKBW3PvgPWqT',
  );

  const legacyPl = analyzeInputUrl('https://open.spotify.com/user/spotify/playlist/37i9dQZF1DXcBWIGoYBM5M');
  assert.equal(legacyPl.source, 'spotify');
  assert.equal(legacyPl.isPlaylist, true);
  assert.equal(legacyPl.spotifyType, 'playlist');
  assert.equal(legacyPl.listId, '37i9dQZF1DXcBWIGoYBM5M');

  const album = analyzeInputUrl('https://open.spotify.com/album/1DFixLWuPkv3KT3TnV35m3');
  assert.equal(album.source, 'spotify');
  assert.equal(album.isPlaylist, true);
  assert.equal(album.spotifyType, 'album');

  const artist = analyzeInputUrl('https://open.spotify.com/artist/64tJ2EAv1R6UaZqc4iOCyj');
  assert.equal(artist.source, 'spotify');
  assert.equal(artist.isPlaylist, true);
  assert.equal(artist.spotifyType, 'artist');

  const shortLink = analyzeInputUrl('https://spotify.link/AbCdEf123');
  assert.equal(shortLink.source, 'spotify');
  assert.equal(shortLink.spotifyType, 'short');
  assert.equal(shortLink.needsRedirect, true);
});

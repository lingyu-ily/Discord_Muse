import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BinaryManager } from '../src/audio/binaryManager.js';
import { CacheManager } from '../src/audio/cacheManager.js';
import { PlayerManager } from '../src/audio/playerManager.js';
import { YtDlpService } from '../src/audio/ytdlp.js';
import { AppDatabase } from '../src/db/repositories.js';
import {
  PlaylistPickerStore,
  buildPlaylistPickerPayload,
} from '../src/discord/interactions/playlistPicker.js';
import { buildEphemeralQueueManagerPayload } from '../src/discord/interactions/queueManager.js';
import { renderPlayerPanel } from '../src/discord/panelRenderer.js';
import type { Track } from '../src/types/music.js';

function assertUniqueCustomIds(components: Array<{ toJSON(): { components?: Array<{ custom_id?: string }> } }>) {
  const seen = new Set<string>();
  for (const row of components) {
    const json = row.toJSON();
    for (const comp of json.components ?? []) {
      if (comp.custom_id) {
        assert.ok(!seen.has(comp.custom_id), `Duplicate custom_id detected: ${comp.custom_id}`);
        seen.add(comp.custom_id);
      }
    }
  }
}

function makeTrack(i: number): Track {
  return {
    id: `track-id-${i}`,
    trackKey: `yt_vid${i}`,
    title: `Song #${i}`,
    author: 'Artist',
    url: `https://www.youtube.com/watch?v=vid${i}`,
    durationSec: 180,
    thumbnail: null,
    source: 'youtube',
    requesterId: 'u1',
    requesterName: 'Tester',
    addedAt: Date.now(),
    cacheState: 'cached',
    cacheProgress: 100,
  };
}

test('Discord interactive payloads never produce duplicate component custom_ids', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'discord-muse-ui-test-'));
  const db = new AppDatabase(path.join(root, 'test.sqlite'));
  db.updateGlobalSettings({ cacheEnabled: false });
  const binaries = new BinaryManager(path.join(root, 'bin'));
  const ytdlp = new YtDlpService(binaries, () => '');
  const cache = new CacheManager(db, path.join(root, 'cache'), ytdlp, null);
  const players = new PlayerManager(db, cache, ytdlp, binaries);

  try {
    const guildId = 'g-ui-test';
    const settings = db.getGuildSettings(guildId);
    const player = players.getOrCreate(guildId);

    // 1. Empty queue (0 tracks -> 1 page) + verify Embed section spacing
    const idlePanel = renderPlayerPanel(player.getSnapshot(), settings, { isControlChannel: true });
    assertUniqueCustomIds(idlePanel.components);
    const idleEmbed = idlePanel.embeds[0].toJSON();
    assert.ok(idleEmbed.description?.includes('\n\n'), 'Idle description blocks should be separated by a blank line');
    assert.ok(idleEmbed.description?.endsWith('\n\u200B'), 'Idle description should end with spacer before fields');
    assert.ok(idleEmbed.fields?.[0]?.value.endsWith('\n\u200B'), 'Playback params field should end with spacer before queue');

    // Playing snapshot section spacing
    const playingPanel = renderPlayerPanel(
      {
        ...player.getSnapshot(),
        status: 'playing',
        voiceChannelId: 'vc1',
        voiceChannelName: 'Music',
        currentTrack: makeTrack(0),
        positionSec: 45,
        durationSec: 180,
      },
      settings,
      { isControlChannel: true },
    );
    assertUniqueCustomIds(playingPanel.components);
    const playingEmbed = playingPanel.embeds[0].toJSON();
    assert.ok(playingEmbed.description?.includes('\n\n'), 'Playing description blocks should be separated by a blank line');
    assert.ok(playingEmbed.description?.endsWith('\n\u200B'), 'Playing description should end with spacer before fields');
    assert.ok(playingEmbed.fields?.[0]?.value.endsWith('\n\u200B'), 'Playback params field should end with spacer before queue');

    assertUniqueCustomIds(buildEphemeralQueueManagerPayload(players, guildId, 0).components);

    // 2. Single page with items (3 tracks -> 1 page)
    player.enqueue([makeTrack(1), makeTrack(2), makeTrack(3)]);
    assertUniqueCustomIds(buildEphemeralQueueManagerPayload(players, guildId, 0).components);

    // 3. Multi-page queue (60 tracks -> 3 pages)
    player.enqueue(Array.from({ length: 57 }, (_, i) => makeTrack(i + 4)));
    assertUniqueCustomIds(buildEphemeralQueueManagerPayload(players, guildId, 0).components);
    assertUniqueCustomIds(buildEphemeralQueueManagerPayload(players, guildId, 1).components);
    assertUniqueCustomIds(buildEphemeralQueueManagerPayload(players, guildId, 2).components);

    // 4. Playlist picker (1 page & multi-page)
    const store = new PlaylistPickerStore();
    const sess1 = store.create({
      guildId,
      userId: 'u1',
      userName: 'Tester',
      voiceChannelId: 'vc1',
      playlist: {
        id: 'pl1',
        title: 'Mix',
        url: 'https://www.youtube.com/watch?v=vid1&list=RD1',
        source: 'youtube',
        currentVideoId: 'vid1',
        currentEntryIndex: 0,
        totalCount: 60,
        entries: Array.from({ length: 60 }, (_, i) => ({
          index: i,
          trackKey: `yt_vid${i}`,
          title: `Mix Song ${i + 1}`,
          author: 'Artist',
          url: `https://www.youtube.com/watch?v=vid${i}`,
          durationSec: 200,
          thumbnail: null,
        })),
      },
    });
    assertUniqueCustomIds(buildPlaylistPickerPayload(sess1, 0).components);
    assertUniqueCustomIds(buildPlaylistPickerPayload(sess1, 1).components);
    assertUniqueCustomIds(buildPlaylistPickerPayload(sess1, 2).components);
  } finally {
    players.shutdownAll();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

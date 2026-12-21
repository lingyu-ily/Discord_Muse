import React, { useEffect, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  AudioLines,
  CheckSquare,
  ClipboardPaste,
  Clock,
  Disc3,
  HardDrive,
  Link2,
  Loader2,
  Music2,
  Pause,
  Play,
  Plus,
  Radio,
  Repeat,
  Repeat1,
  Search,
  Shuffle,
  SkipBack,
  SkipForward,
  SlidersHorizontal,
  Square,
  Trash2,
  Users,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { apiRequest, formatDuration } from '../api';
import { PlaylistPickerModal } from '../components/PlaylistPickerModal';
import type {
  GuildPlayerSnapshot,
  GuildSummary,
  LoopMode,
  PlaylistEntry,
  PlaylistInspection,
  Track,
} from '../types';

interface PlayerPageProps {
  guild: GuildSummary;
  state: GuildPlayerSnapshot | null;
  onStateChange: (snap: GuildPlayerSnapshot) => void;
  onNotify: (msg: string, type?: 'success' | 'error') => void;
}

export const PlayerPage: React.FC<PlayerPageProps> = ({
  guild,
  state,
  onStateChange,
  onNotify,
}) => {
  const [linkInput, setLinkInput] = useState('');
  const [playNext, setPlayNext] = useState(false);
  const [resolving, setResolving] = useState(false);
  const [selectedVoiceId, setSelectedVoiceId] = useState(
    state?.voiceChannelId || guild.voiceChannels[0]?.id || '',
  );
  const [playlistModal, setPlaylistModal] = useState<PlaylistInspection | null>(null);
  const [searchResults, setSearchResults] = useState<PlaylistEntry[] | null>(null);
  const [searchResultSource, setSearchResultSource] = useState<'youtube' | 'spotify'>('youtube');
  const [searchSourcePref, setSearchSourcePref] = useState<'auto' | 'youtube' | 'spotify'>('auto');
  const [selectedQueueIds, setSelectedQueueIds] = useState<Set<string>>(new Set());
  const [volumeDraft, setVolumeDraft] = useState<number | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (state?.voiceChannelId) {
      setSelectedVoiceId(state.voiceChannelId);
    } else if (!selectedVoiceId && guild.voiceChannels[0]?.id) {
      setSelectedVoiceId(guild.voiceChannels[0].id);
    }
  }, [guild.id, guild.voiceChannels, state?.voiceChannelId]);

  // Clear queue selection when guild changes
  useEffect(() => {
    setSelectedQueueIds(new Set());
    setSearchResults(null);
  }, [guild.id]);

  // Tick countdown display smoothly when emptyLeaveAt is active
  useEffect(() => {
    if (!state?.emptyLeaveAt) return;
    const t = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(t);
  }, [state?.emptyLeaveAt]);

  const sendControl = async (action: string, value?: unknown) => {
    try {
      const res = await apiRequest<{ state: GuildPlayerSnapshot }>(
        `/api/guilds/${guild.id}/player/control`,
        {
          method: 'POST',
          body: JSON.stringify({ action, value }),
        },
      );
      onStateChange(res.state);
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  };

  const handleToggleNormalization = async () => {
    if (!state) return;
    try {
      await apiRequest(`/api/guilds/${guild.id}/settings`, {
        method: 'PUT',
        body: JSON.stringify({ normalizeVolume: !state.normalizeVolume }),
      });
      onNotify(
        !state.normalizeVolume
          ? `已開啟標準化音量 (${state.normalizeTargetLufs} LUFS)`
          : '已關閉標準化音量',
        'success',
      );
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  };

  const handleToggleTrackFade = async () => {
    if (!state) return;
    try {
      const nextEnabled = !state.trackFadeEnabled;
      await apiRequest(`/api/guilds/${guild.id}/settings`, {
        method: 'PUT',
        body: JSON.stringify({ trackFadeEnabled: nextEnabled }),
      });
      const modeLabel = state.trackFadeMode === 'crossfade' ? 'Crossfade' : '依序淡出淡入';
      onNotify(
        nextEnabled
          ? `已開啟接歌過渡（${modeLabel} ${state.trackFadeSec}s）`
          : '已關閉接歌淡出淡入',
        'success',
      );
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  };

  const handleJoinVoice = async () => {
    if (!selectedVoiceId) {
      onNotify('請先選擇語音頻道', 'error');
      return;
    }
    try {
      const res = await apiRequest<{ state: GuildPlayerSnapshot }>(
        `/api/guilds/${guild.id}/voice/join`,
        {
          method: 'POST',
          body: JSON.stringify({ channelId: selectedVoiceId }),
        },
      );
      onStateChange(res.state);
      onNotify('已加入語音頻道', 'success');
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  };

  const handleLeaveVoice = async () => {
    try {
      const res = await apiRequest<{ state: GuildPlayerSnapshot }>(
        `/api/guilds/${guild.id}/voice/leave`,
        { method: 'POST' },
      );
      onStateChange(res.state);
      onNotify('已離開語音頻道（佇列已保留）', 'success');
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  };

  const enqueueEntries = async (
    items: Array<Pick<Track, 'trackKey' | 'title' | 'author' | 'url' | 'durationSec' | 'thumbnail'> & { source?: string }>,
  ) => {
    const res = await apiRequest<{ addedCount: number; state: GuildPlayerSnapshot }>(
      `/api/guilds/${guild.id}/player/enqueue`,
      {
        method: 'POST',
        body: JSON.stringify({
          tracks: items,
          playNext,
          voiceChannelId: state?.voiceChannelId || selectedVoiceId || undefined,
        }),
      },
    );
    onStateChange(res.state);
    onNotify(`已加入 ${res.addedCount} 首曲目並啟動背景預先緩存`, 'success');
  };

  const handleSubmitLink = async (e?: React.FormEvent, mode: 'auto' | 'search' = 'auto') => {
    e?.preventDefault();
    const query = linkInput.trim();
    if (!query) return;

    setResolving(true);
    setSearchResults(null);
    try {
      const res = await apiRequest<
        | { type: 'playlist'; playlist: PlaylistInspection }
        | { type: 'search'; results: PlaylistEntry[]; source?: 'youtube' | 'spotify' }
        | { type: 'track'; track: Track }
      >(`/api/guilds/${guild.id}/player/resolve`, {
        method: 'POST',
        body: JSON.stringify({ query, mode, searchSource: searchSourcePref }),
      });

      if (res.type === 'playlist') {
        if (res.playlist.entries.length === 0) {
          onNotify('此合輯內沒有可播放的曲目', 'error');
        } else {
          setPlaylistModal(res.playlist);
        }
      } else if (res.type === 'search') {
        setSearchResultSource(res.source ?? 'youtube');
        setSearchResults(res.results);
      } else if (res.type === 'track') {
        await enqueueEntries([res.track]);
        setLinkInput('');
      }
    } catch (err) {
      onNotify((err as Error).message, 'error');
    } finally {
      setResolving(false);
    }
  };

  const handleToggleSpotifyConnect = async () => {
    if (!state) return;
    try {
      if (state.spotifyConnectActive) {
        const res = await apiRequest<{ state: GuildPlayerSnapshot }>(
          `/api/guilds/${guild.id}/spotify/disconnect`,
          { method: 'POST' },
        );
        onStateChange(res.state);
        onNotify('已關閉 Spotify Connect 投放模式', 'success');
      } else {
        const res = await apiRequest<{ state: GuildPlayerSnapshot }>(
          `/api/guilds/${guild.id}/spotify/connect`,
          {
            method: 'POST',
            body: JSON.stringify({
              voiceChannelId: state.voiceChannelId || selectedVoiceId || undefined,
            }),
          },
        );
        onStateChange(res.state);
        onNotify('已開啟 Spotify Connect 投放模式！請於官方 Spotify App 選擇本裝置播放', 'success');
      }
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  };

  const handlePasteClipboard = async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (text) {
        setLinkInput(text.trim());
      }
    } catch {
      onNotify('瀏覽器未授權讀取剪貼簿，請直接於輸入框按 Ctrl+V 貼上', 'error');
    }
  };

  const handleRemoveSelected = async () => {
    const ids = [...selectedQueueIds];
    if (ids.length === 0) return;
    try {
      const res = await apiRequest<{ removedCount: number; state: GuildPlayerSnapshot }>(
        `/api/guilds/${guild.id}/queue/remove`,
        {
          method: 'POST',
          body: JSON.stringify({ ids }),
        },
      );
      setSelectedQueueIds(new Set());
      onStateChange(res.state);
      onNotify(`已移除 ${res.removedCount} 首曲目`, 'success');
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  };

  const handleRemoveSingle = async (id: string) => {
    try {
      const res = await apiRequest<{ state: GuildPlayerSnapshot }>(
        `/api/guilds/${guild.id}/queue/remove`,
        {
          method: 'POST',
          body: JSON.stringify({ ids: [id] }),
        },
      );
      setSelectedQueueIds((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
      onStateChange(res.state);
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  };

  const handleMove = async (from: number, to: number) => {
    try {
      const res = await apiRequest<{ state: GuildPlayerSnapshot }>(
        `/api/guilds/${guild.id}/queue/move`,
        {
          method: 'POST',
          body: JSON.stringify({ from, to }),
        },
      );
      onStateChange(res.state);
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  };

  const cycleLoop = () => {
    const order: LoopMode[] = ['off', 'queue', 'track'];
    const cur = state?.loopMode ?? 'off';
    const next = order[(order.indexOf(cur) + 1) % order.length];
    void sendControl('loop', next);
  };

  const track = state?.currentTrack ?? null;
  const displayVolume = volumeDraft ?? state?.volume ?? 100;
  const emptyRemainSec = state?.emptyLeaveAt
    ? Math.max(0, Math.ceil((state.emptyLeaveAt - nowMs) / 1000))
    : null;

  return (
    <div className="space-y-6">
      {/* Sticky Persistent Direct Link Input Bar */}
      <div className="sticky top-0 z-20 -mx-1 px-1 pt-1 pb-2 bg-slate-950/90 backdrop-blur-md">
        <form
          onSubmit={(e) => void handleSubmitLink(e, 'auto')}
          className="rounded-2xl border border-indigo-500/30 bg-slate-900/95 p-3 shadow-lg shadow-indigo-950/30"
        >
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative flex-1 min-w-[240px]">
              <Link2 className="h-4 w-4 text-indigo-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={linkInput}
                onChange={(e) => setLinkInput(e.target.value)}
                placeholder={
                  state?.playbackSourceMode === 'spotify'
                    ? '貼入 Spotify 單曲 / 專輯 / 歌單連結，或輸入歌名搜尋 Spotify...'
                    : state?.playbackSourceMode === 'dual'
                      ? '貼入 YouTube / Spotify 連結、歌單網址，或輸入歌曲關鍵字...'
                      : '直接貼入 YouTube / 音樂連結（支援 &list= 合輯選單）或輸入歌曲關鍵字...'
                }
                className="w-full rounded-xl border border-slate-700/80 bg-slate-950/80 pl-10 pr-20 py-2.5 text-sm text-white placeholder-slate-500 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/25"
              />
              <button
                type="button"
                onClick={() => void handlePasteClipboard()}
                title="貼上剪貼簿連結"
                className="absolute right-2 top-1/2 -translate-y-1/2 inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-slate-300 cursor-pointer"
              >
                <ClipboardPaste className="h-3.5 w-3.5" />
                貼上
              </button>
            </div>

            <label className="inline-flex items-center gap-1.5 px-2.5 py-2 rounded-xl bg-slate-800/70 text-xs text-slate-300 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={playNext}
                onChange={(e) => setPlayNext(e.target.checked)}
                className="rounded border-slate-600 bg-slate-900 text-indigo-500"
              />
              插播
            </label>

            {state?.playbackSourceMode === 'dual' && (
              <select
                value={searchSourcePref}
                onChange={(e) =>
                  setSearchSourcePref(e.target.value as 'auto' | 'youtube' | 'spotify')
                }
                title="雙模式關鍵字搜尋來源"
                className="rounded-xl border border-slate-700 bg-slate-950 px-2.5 py-2 text-xs text-slate-200"
              >
                <option value="auto">搜尋：YouTube</option>
                <option value="spotify">搜尋：Spotify</option>
              </select>
            )}

            <button
              type="button"
              disabled={resolving || !linkInput.trim()}
              onClick={() => void handleSubmitLink(undefined, 'search')}
              className="inline-flex items-center gap-1.5 px-3.5 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-xs font-semibold text-slate-200 transition cursor-pointer"
            >
              <Search className="h-4 w-4" />
              搜尋清單
            </button>

            <button
              type="submit"
              disabled={resolving || !linkInput.trim()}
              className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-xs font-semibold text-white transition cursor-pointer"
            >
              {resolving ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Plus className="h-4 w-4" />
              )}
              {resolving ? '解析中...' : '加入播放'}
            </button>
          </div>

          {/* Inline search results dropdown */}
          {searchResults && (
            <div className="mt-3 rounded-xl border border-slate-800 bg-slate-950/90 max-h-64 overflow-y-auto divide-y divide-slate-800/70">
              <div className="flex items-center justify-between px-3 py-2 text-xs text-slate-400">
                <span>搜尋結果（點擊即可加入佇列）</span>
                <button
                  type="button"
                  onClick={() => setSearchResults(null)}
                  className="text-slate-400 hover:text-white cursor-pointer"
                >
                  關閉
                </button>
              </div>
              {searchResults.map((item) => (
                <button
                  key={`${item.trackKey}-${item.index}`}
                  type="button"
                  onClick={() => {
                    void enqueueEntries([{ ...item, source: searchResultSource }]).then(() => {
                      setSearchResults(null);
                      setLinkInput('');
                    });
                  }}
                  className="w-full flex items-center gap-3 px-3 py-2 text-left hover:bg-slate-800/70 cursor-pointer"
                >
                  {item.thumbnail && (
                    <img src={item.thumbnail} alt="" className="h-8 w-11 rounded object-cover" />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="text-sm text-slate-100 truncate">{item.title}</div>
                    <div className="text-xs text-slate-400 truncate">{item.author}</div>
                  </div>
                  <span className="text-xs font-mono text-slate-400">
                    {formatDuration(item.durationSec)}
                  </span>
                </button>
              ))}
            </div>
          )}
        </form>
      </div>

      {/* Voice Channel Connection Strip */}
      <div className="rounded-2xl border border-slate-800 bg-slate-900/70 p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div
            className={`h-10 w-10 rounded-xl flex items-center justify-center ${
              state?.voiceChannelId
                ? 'bg-emerald-500/15 text-emerald-400 border border-emerald-500/30'
                : 'bg-slate-800 text-slate-400'
            }`}
          >
            <Radio className="h-5 w-5" />
          </div>
          <div>
            <div className="text-sm font-semibold text-white">
              {state?.voiceChannelId ? `已連線：${state.voiceChannelName}` : '尚未加入語音頻道'}
            </div>
            <div className="text-xs text-slate-400 flex flex-wrap items-center gap-2.5 mt-0.5">
              <span className="inline-flex items-center gap-1">
                <Users className="h-3.5 w-3.5" />
                頻道真人數：{state?.humanCount ?? 0}
              </span>
              <span
                className={`px-2 py-0.5 rounded-md text-[11px] font-semibold border ${
                  state?.playbackSourceMode === 'spotify'
                    ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                    : state?.playbackSourceMode === 'dual'
                      ? 'bg-indigo-500/15 text-indigo-300 border-indigo-500/30'
                      : 'bg-slate-800 text-slate-300 border-slate-700'
                }`}
              >
                {state?.playbackSourceMode === 'spotify'
                  ? 'Spotify 模式'
                  : state?.playbackSourceMode === 'dual'
                    ? '雙模式'
                    : 'YouTube 模式'}
              </span>
              {state?.spotifyConnectActive && (
                <span className="px-2 py-0.5 rounded-md text-[11px] font-semibold bg-emerald-500/20 text-emerald-300 border border-emerald-500/40">
                  🟢 Spotify Connect 投放中
                </span>
              )}
              {state?.pausedByEmptyChannel && (
                <span className="text-amber-400 font-medium">頻道無人已暫停</span>
              )}
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <select
            value={selectedVoiceId}
            onChange={(e) => setSelectedVoiceId(e.target.value)}
            className="rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-200 focus:border-indigo-500 focus:outline-none"
          >
            <option value="">選擇語音頻道...</option>
            {guild.voiceChannels.map((vc) => (
              <option key={vc.id} value={vc.id}>
                🔊 {vc.name} ({vc.memberCount} 人)
              </option>
            ))}
          </select>
          <button
            type="button"
            onClick={() => void handleJoinVoice()}
            className="px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-xs font-semibold text-white cursor-pointer"
          >
            {state?.voiceChannelId ? '切換頻道' : '加入語音'}
          </button>
          {(state?.playbackSourceMode === 'spotify' || state?.playbackSourceMode === 'dual') && (
            <button
              type="button"
              onClick={() => void handleToggleSpotifyConnect()}
              className={`px-3.5 py-2 rounded-xl text-xs font-semibold transition cursor-pointer ${
                state.spotifyConnectActive
                  ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 hover:bg-emerald-500/30'
                  : 'bg-slate-800 hover:bg-emerald-600/80 text-slate-200'
              }`}
            >
              {state.spotifyConnectActive ? '🟢 關閉 Spotify 投放' : '🟢 開啟 Spotify 投放'}
            </button>
          )}
          {state?.voiceChannelId && (
            <button
              type="button"
              onClick={() => void handleLeaveVoice()}
              className="px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-rose-600/80 text-xs font-semibold text-slate-200 transition cursor-pointer"
            >
              離開頻道
            </button>
          )}
        </div>
      </div>

      {/* Empty-Channel Pause Countdown Alert */}
      {emptyRemainSec !== null && (
        <div className="rounded-2xl border border-amber-500/40 bg-amber-500/10 px-4 py-3 flex items-center gap-3 text-amber-200 text-sm">
          <Clock className="h-5 w-5 text-amber-400 shrink-0" />
          <div>
            語音頻道目前無聆聽者，播放已暫停；將於{' '}
            <span className="font-mono font-bold text-amber-300">
              {formatDuration(emptyRemainSec)}
            </span>{' '}
            後自動退出語音頻道（有人加入時將自動取消倒數）。
          </div>
        </div>
      )}

      {/* Now Playing Hero Card */}
      <div className="rounded-2xl border border-slate-800 bg-gradient-to-br from-slate-900 via-slate-900 to-indigo-950/30 p-6 shadow-xl">
        <div className="flex flex-col md:flex-row gap-6">
          {/* Cover art */}
          <div className="w-full md:w-44 h-44 rounded-2xl overflow-hidden bg-slate-800/80 border border-slate-700/60 shrink-0 flex items-center justify-center">
            {track?.thumbnail ? (
              <img src={track.thumbnail} alt={track.title} className="w-full h-full object-cover" />
            ) : (
              <Disc3 className="h-16 w-16 text-slate-600" />
            )}
          </div>

          {/* Info & Controls */}
          <div className="flex-1 min-w-0 flex flex-col justify-between">
            <div>
              <div className="flex flex-wrap items-center gap-2 mb-2">
                <span
                  className={`px-2.5 py-0.5 rounded-full text-xs font-semibold ${
                    state?.status === 'playing'
                      ? 'bg-indigo-500/20 text-indigo-300 border border-indigo-500/30'
                      : state?.status === 'paused'
                        ? 'bg-amber-500/20 text-amber-300 border border-amber-500/30'
                        : 'bg-slate-800 text-slate-400'
                  }`}
                >
                  {state?.status === 'playing'
                    ? '播放中'
                    : state?.status === 'paused'
                      ? '已暫停'
                      : state?.status === 'buffering'
                        ? '緩衝載入中'
                        : '待機中'}
                </span>

                {state?.playingDefaultPlaylist && (
                  <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-semibold bg-violet-500/20 text-violet-200 border border-violet-500/35">
                    <Radio className="h-3 w-3" />
                    預設播放清單
                  </span>
                )}

                {track && (
                  <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs bg-slate-800 text-slate-300">
                    <HardDrive className="h-3 w-3 text-emerald-400" />
                    {track.cacheState === 'cached'
                      ? '本機緩存秒播'
                      : track.cacheState === 'downloading'
                        ? `緩存下載中 ${track.cacheProgress}%`
                        : '背景緩存排隊中'}
                  </span>
                )}

                <button
                  type="button"
                  onClick={() => void handleToggleNormalization()}
                  title="點擊快速切換 EBU R128 標準化音量"
                  className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-medium border transition cursor-pointer ${
                    state?.normalizeVolume
                      ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30 hover:bg-emerald-500/25'
                      : 'bg-slate-800/80 text-slate-400 border-slate-700 hover:text-slate-200'
                  }`}
                >
                  <SlidersHorizontal className="h-3 w-3" />
                  標準化音量：{state?.normalizeVolume ? `${state.normalizeTargetLufs} LUFS` : '關閉'}
                </button>

                <button
                  type="button"
                  onClick={() => void handleToggleTrackFade()}
                  title="點擊快速切換接歌淡出淡入"
                  className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-medium border transition cursor-pointer ${
                    state?.trackFadeEnabled
                      ? 'bg-cyan-500/15 text-cyan-300 border-cyan-500/30 hover:bg-cyan-500/25'
                      : 'bg-slate-800/80 text-slate-400 border-slate-700 hover:text-slate-200'
                  }`}
                >
                  <AudioLines className="h-3 w-3" />
                  接歌過渡：
                  {state?.trackFadeEnabled
                    ? `${state.trackFadeMode === 'crossfade' ? 'Crossfade' : '依序'} ${state.trackFadeSec}s`
                    : '關閉'}
                </button>
              </div>

              {track ? (
                <>
                  <a
                    href={track.url}
                    target="_blank"
                    rel="noreferrer"
                    className="block text-xl font-bold text-white hover:text-indigo-300 truncate transition"
                  >
                    {track.title}
                  </a>
                  <p className="text-sm text-slate-400 mt-0.5 truncate">
                    {track.author} • 點歌者：{track.requesterName}
                  </p>
                </>
              ) : (
                <>
                  <h2 className="text-xl font-bold text-slate-300">目前沒有播放中的音樂</h2>
                  <p className="text-sm text-slate-500 mt-1">
                    在上方常駐輸入欄直接貼上連結或輸入關鍵字即可開始播放
                  </p>
                </>
              )}
            </div>

            {/* Seek bar */}
            <div className="mt-4">
              <input
                type="range"
                min={0}
                max={Math.max(1, track?.durationSec || 1)}
                value={Math.min(state?.positionSec ?? 0, track?.durationSec || 1)}
                disabled={!track || track.durationSec <= 0}
                onChange={(e) => void sendControl('seek', Number(e.target.value))}
                className="w-full accent-indigo-500 cursor-pointer disabled:opacity-40"
              />
              <div className="flex justify-between text-xs font-mono text-slate-400 mt-1">
                <span>{formatDuration(state?.positionSec ?? 0)}</span>
                <span>{formatDuration(track?.durationSec ?? 0)}</span>
              </div>
            </div>

            {/* Transport controls & Volume */}
            <div className="mt-4 flex flex-wrap items-center justify-between gap-4">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void sendControl('previous')}
                  className="p-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer"
                  title="上一首 / 重播"
                >
                  <SkipBack className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={() => void sendControl('toggle')}
                  className="p-3 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white shadow-lg shadow-indigo-600/30 cursor-pointer"
                  title="播放 / 暫停"
                >
                  {state?.status === 'playing' ? (
                    <Pause className="h-5 w-5" />
                  ) : (
                    <Play className="h-5 w-5" />
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => void sendControl('skip', 1)}
                  className="p-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer"
                  title="跳過"
                >
                  <SkipForward className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={() => void sendControl('stop')}
                  className="p-2.5 rounded-xl bg-slate-800 hover:bg-rose-600/80 text-slate-200 transition cursor-pointer"
                  title="停止並清空"
                >
                  <Square className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={cycleLoop}
                  className={`p-2.5 rounded-xl transition cursor-pointer ${
                    state?.loopMode !== 'off'
                      ? 'bg-indigo-500/20 text-indigo-300 border border-indigo-500/40'
                      : 'bg-slate-800 hover:bg-slate-700 text-slate-300'
                  }`}
                  title={`循環模式：${state?.loopMode ?? 'off'}`}
                >
                  {state?.loopMode === 'track' ? (
                    <Repeat1 className="h-4 w-4" />
                  ) : (
                    <Repeat className="h-4 w-4" />
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => void sendControl('shuffle')}
                  className="p-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 cursor-pointer"
                  title="隨機打亂佇列"
                >
                  <Shuffle className="h-4 w-4" />
                </button>
              </div>

              {/* Volume */}
              <div className="flex items-center gap-2 min-w-[180px]">
                <button
                  type="button"
                  onClick={() => void sendControl('volume', displayVolume === 0 ? 100 : 0)}
                  className="text-slate-400 hover:text-white cursor-pointer"
                >
                  {displayVolume === 0 ? (
                    <VolumeX className="h-4 w-4" />
                  ) : (
                    <Volume2 className="h-4 w-4" />
                  )}
                </button>
                <input
                  type="range"
                  min={0}
                  max={150}
                  value={displayVolume}
                  onChange={(e) => setVolumeDraft(Number(e.target.value))}
                  onMouseUp={() => {
                    if (volumeDraft !== null) {
                      void sendControl('volume', volumeDraft);
                      setVolumeDraft(null);
                    }
                  }}
                  onTouchEnd={() => {
                    if (volumeDraft !== null) {
                      void sendControl('volume', volumeDraft);
                      setVolumeDraft(null);
                    }
                  }}
                  className="flex-1 accent-indigo-500 cursor-pointer"
                />
                <span className="text-xs font-mono text-slate-300 w-10 text-right">
                  {displayVolume}%
                </span>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Queue List with Multi-Select Removal & Pre-Cache Progress */}
      <div className="rounded-2xl border border-slate-800 bg-slate-900/70 overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-800 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Music2 className="h-5 w-5 text-indigo-400" />
            <h3 className="font-semibold text-white">
              待播佇列 ({state?.queue.length ?? 0} 首)
            </h3>
          </div>
          <div className="flex items-center gap-2">
            {selectedQueueIds.size > 0 && (
              <button
                type="button"
                onClick={() => void handleRemoveSelected()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-rose-600 hover:bg-rose-500 text-xs font-semibold text-white cursor-pointer"
              >
                <Trash2 className="h-3.5 w-3.5" />
                移除已選 ({selectedQueueIds.size})
              </button>
            )}
            {(state?.queue.length ?? 0) > 0 && (
              <button
                type="button"
                onClick={() => void sendControl('clear')}
                className="px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs font-medium text-slate-300 cursor-pointer"
              >
                清空佇列
              </button>
            )}
          </div>
        </div>

        {!state || state.queue.length === 0 ? (
          <div className="p-10 text-center text-sm text-slate-500 space-y-1">
            <div>待播佇列目前為空。在上方輸入欄貼上連結即可新增音樂！</div>
            {state?.defaultPlaylistEnabled && state.defaultPlaylistCount > 0 && (
              <div className="text-xs text-violet-300/80">
                📻 預設歌單「{state.activeDefaultPlaylistName}」已啟用（{state.defaultPlaylistCount} 首 •{' '}
                {state.defaultPlaylistMode === 'sequential' ? '依序循環' : '隨機播放'}）
                {state.defaultPlaylistSuppressed
                  ? ' — 目前因手動停止待機中，按播放即可恢復'
                  : ' — 沒有點歌時會自動接播'}
              </div>
            )}
          </div>
        ) : (
          <div className="divide-y divide-slate-800/70">
            {state.queue.map((item, idx) => {
              const checked = selectedQueueIds.has(item.id);
              return (
                <div
                  key={item.id}
                  className={`px-4 py-3 flex items-center gap-3 transition ${
                    checked ? 'bg-indigo-500/10' : 'hover:bg-slate-800/40'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() =>
                      setSelectedQueueIds((prev) => {
                        const next = new Set(prev);
                        if (next.has(item.id)) next.delete(item.id);
                        else next.add(item.id);
                        return next;
                      })
                    }
                    className="text-slate-400 hover:text-indigo-400 cursor-pointer"
                  >
                    {checked ? (
                      <CheckSquare className="h-4 w-4 text-indigo-400" />
                    ) : (
                      <Square className="h-4 w-4" />
                    )}
                  </button>

                  <span className="text-xs font-mono text-slate-500 w-6 text-right">
                    {idx + 1}
                  </span>

                  {item.thumbnail && (
                    <img
                      src={item.thumbnail}
                      alt=""
                      className="h-10 w-14 rounded-lg object-cover bg-slate-800 shrink-0"
                    />
                  )}

                  <div className="min-w-0 flex-1">
                    <a
                      href={item.url}
                      target="_blank"
                      rel="noreferrer"
                      className="text-sm font-medium text-slate-100 hover:text-indigo-300 truncate block"
                    >
                      {item.title}
                    </a>
                    <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400 mt-0.5">
                      <span className="truncate">{item.author}</span>
                      <span>•</span>
                      <span>{item.requesterName}</span>
                      <span>•</span>
                      {item.cacheState === 'cached' ? (
                        <span className="text-emerald-400">💾 已緩存</span>
                      ) : item.cacheState === 'downloading' ? (
                        <span className="text-amber-300">⏳ 預先緩存 {item.cacheProgress}%</span>
                      ) : item.cacheState === 'queued' ? (
                        <span className="text-sky-400">📥 排隊緩存</span>
                      ) : (
                        <span className="text-slate-500">待機</span>
                      )}
                    </div>
                  </div>

                  <span className="text-xs font-mono text-slate-400 shrink-0">
                    {formatDuration(item.durationSec)}
                  </span>

                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      disabled={idx === 0}
                      onClick={() => void handleMove(idx, idx - 1)}
                      className="p-1.5 rounded-lg hover:bg-slate-700 disabled:opacity-30 text-slate-400 cursor-pointer"
                      title="上移"
                    >
                      <ArrowUp className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      disabled={idx === state.queue.length - 1}
                      onClick={() => void handleMove(idx, idx + 1)}
                      className="p-1.5 rounded-lg hover:bg-slate-700 disabled:opacity-30 text-slate-400 cursor-pointer"
                      title="下移"
                    >
                      <ArrowDown className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleRemoveSingle(item.id)}
                      className="p-1.5 rounded-lg hover:bg-rose-500/20 text-slate-400 hover:text-rose-400 cursor-pointer"
                      title="移除"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {playlistModal && (
        <PlaylistPickerModal
          playlist={playlistModal}
          onClose={() => setPlaylistModal(null)}
          onConfirm={async (entries) => {
            await enqueueEntries(entries.map((e) => ({ ...e, source: playlistModal.source })));
            setLinkInput('');
          }}
        />
      )}
    </div>
  );
};

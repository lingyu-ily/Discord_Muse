import React, { useEffect, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  CheckSquare,
  ClipboardPaste,
  Link2,
  ListMusic,
  Loader2,
  Play,
  Plus,
  Radio,
  Search,
  Shuffle,
  Square,
  Trash2,
  Zap,
} from 'lucide-react';
import { apiRequest, formatDuration } from '../api';
import { PlaylistPickerModal } from '../components/PlaylistPickerModal';
import type {
  DefaultPlaylistMode,
  DefaultPlaylistSummary,
  DefaultPlaylistTrack,
  GuildPlayerSnapshot,
  GuildSummary,
  PlaylistEntry,
  PlaylistInspection,
  Track,
} from '../types';

interface DefaultPlaylistResponse {
  playlists: DefaultPlaylistSummary[];
  playlistId: string;
  settings: {
    defaultPlaylistEnabled: boolean;
    defaultPlaylistMode: DefaultPlaylistMode;
    defaultPlaylistInterruptOnRequest: boolean;
  };
  tracks: DefaultPlaylistTrack[];
  state: GuildPlayerSnapshot;
}

interface DefaultPlaylistPageProps {
  guild: GuildSummary;
  playerState: GuildPlayerSnapshot | null;
  onStateChange: (snap: GuildPlayerSnapshot) => void;
  onNotify: (msg: string, type?: 'success' | 'error') => void;
}

export const DefaultPlaylistPage: React.FC<DefaultPlaylistPageProps> = ({
  guild,
  playerState,
  onStateChange,
  onNotify,
}) => {
  const [playlists, setPlaylists] = useState<DefaultPlaylistSummary[]>([]);
  const [editingId, setEditingId] = useState('');
  const [dialog, setDialog] = useState<'create' | 'rename' | 'delete' | null>(null);
  const [draftName, setDraftName] = useState('');
  const [busy, setBusy] = useState(false);
  const editing = playlists.find((item) => item.id === editingId);
  const activeId = playerState?.activeDefaultPlaylistId;
  const isActive = !!editingId && editingId === activeId;
  const baseUrl = `/api/guilds/${encodeURIComponent(guild.id)}/default-playlist`;
  const playlistUrl = (action: string) => {
    if (!editingId) throw new Error('請先選擇要編輯的歌單。');
    return `${baseUrl}/${action}?playlistId=${encodeURIComponent(editingId)}`;
  };
  const [tracks, setTracks] = useState<DefaultPlaylistTrack[]>([]);
  const [enabled, setEnabled] = useState(true);
  const [mode, setMode] = useState<DefaultPlaylistMode>('shuffle');
  const [interruptOnRequest, setInterruptOnRequest] = useState(true);
  const [loading, setLoading] = useState(true);
  const [savingSettings, setSavingSettings] = useState(false);

  const [linkInput, setLinkInput] = useState('');
  const [resolving, setResolving] = useState(false);
  const [playlistModal, setPlaylistModal] = useState<PlaylistInspection | null>(null);
  const [searchResults, setSearchResults] = useState<PlaylistEntry[] | null>(null);
  const [searchResultSource, setSearchResultSource] = useState<'youtube' | 'spotify'>('youtube');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [selectedVoiceId, setSelectedVoiceId] = useState(
    playerState?.voiceChannelId || guild.voiceChannels[0]?.id || '',
  );

  const applyResponse = (data: DefaultPlaylistResponse) => {
    if (editingId !== data.playlistId) {
      setSelectedIds(new Set());
      setSearchResults(null);
      setPlaylistModal(null);
      setDialog(null);
      setLinkInput('');
    }
    setEditingId(data.playlistId);
    setPlaylists(data.playlists);
    setTracks(data.tracks);
    setEnabled(data.settings.defaultPlaylistEnabled);
    setMode(data.settings.defaultPlaylistMode);
    setInterruptOnRequest(data.settings.defaultPlaylistInterruptOnRequest);
    if (data.state) {
      onStateChange(data.state);
    }
  };

  const loadData = async (id?: string) => {
    setLoading(true);
    try {
      const data = await apiRequest<DefaultPlaylistResponse>(
        id ? `${baseUrl}?playlistId=${encodeURIComponent(id)}` : baseUrl,
      );
      applyResponse(data);
    } catch (err) {
      onNotify((err as Error).message, 'error');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadData();
  }, [guild.id]);

  // Discord may switch to a playlist created in another browser. Keep the editor pinned.
  useEffect(() => {
    if (loading || busy || !editingId || !activeId || playerState?.guildId !== guild.id) return;
    const known = playlists.find((p) => p.id === activeId);
    if (known?.name === playerState.activeDefaultPlaylistName && known?.trackCount === playerState.defaultPlaylistCount) return;
    let cancelled = false;
    void apiRequest<DefaultPlaylistResponse>(`${baseUrl}?playlistId=${encodeURIComponent(editingId)}`)
      .then((data) => {
        if (cancelled) return;
        setPlaylists(data.playlists);
        setTracks(data.tracks);
      })
      .catch((err) => {
        if (cancelled) return;
        if (err.status === 404) void loadData();
        else onNotify(err.message, 'error');
      });
    return () => { cancelled = true; };
  }, [activeId, playerState?.activeDefaultPlaylistName, playerState?.defaultPlaylistCount, editingId, busy, loading]);

  const managePlaylist = async (action: 'create' | 'rename' | 'delete' | 'activate') => {
    setBusy(true);
    try {
      const data = await apiRequest<DefaultPlaylistResponse>(`${baseUrl}/manage`, {
        method: 'POST',
        body: JSON.stringify({ action, playlistId: editingId, name: draftName.trim() }),
      });
      applyResponse(data);
      setDialog(null);
      const messages = {
        create: '已新增歌單，可開始加入歌曲',
        rename: '已更新歌單名稱',
        delete: '已刪除歌單',
        activate: `已選用「${data.state.activeDefaultPlaylistName}」，保留目前歌曲及待播佇列`,
      };
      onNotify(messages[action], 'success');
    } catch (err) {
      onNotify((err as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (playerState?.voiceChannelId) {
      setSelectedVoiceId(playerState.voiceChannelId);
    } else if (!selectedVoiceId && guild.voiceChannels[0]?.id) {
      setSelectedVoiceId(guild.voiceChannels[0].id);
    }
  }, [guild.id, guild.voiceChannels, playerState?.voiceChannelId]);

  const updateSettings = async (patch: {
    defaultPlaylistEnabled?: boolean;
    defaultPlaylistMode?: DefaultPlaylistMode;
    defaultPlaylistInterruptOnRequest?: boolean;
  }) => {
    setSavingSettings(true);
    try {
      const updated = await apiRequest<{
        defaultPlaylistEnabled: boolean;
        defaultPlaylistMode: DefaultPlaylistMode;
        defaultPlaylistInterruptOnRequest: boolean;
      }>(`/api/guilds/${encodeURIComponent(guild.id)}/settings`, {
        method: 'PUT',
        body: JSON.stringify(patch),
      });
      setEnabled(updated.defaultPlaylistEnabled);
      setMode(updated.defaultPlaylistMode);
      setInterruptOnRequest(updated.defaultPlaylistInterruptOnRequest);
      onNotify('預設播放清單設定已更新！', 'success');
    } catch (err) {
      onNotify((err as Error).message, 'error');
    } finally {
      setSavingSettings(false);
    }
  };

  const addTracks = async (
    items: Array<
      Pick<Track, 'trackKey' | 'title' | 'author' | 'url' | 'durationSec' | 'thumbnail'> & {
        source?: string;
      }
    >,
  ) => {
    setBusy(true);
    try {
      const res = await apiRequest<
        DefaultPlaylistResponse & {
          addedCount: number;
          skippedDuplicates: number;
          rejectedLimit: number;
        }
      >(playlistUrl('tracks'), {
        method: 'POST',
        body: JSON.stringify({ tracks: items }),
      });
      applyResponse(res);
      const notes: string[] = [];
      if (res.skippedDuplicates > 0) notes.push(`略過 ${res.skippedDuplicates} 首重複`);
      if (res.rejectedLimit > 0) notes.push(`超出上限略過 ${res.rejectedLimit} 首`);
      const extra = notes.length > 0 ? `（${notes.join('，')}）` : '';
      onNotify(
        res.addedCount > 0
          ? `已新增 ${res.addedCount} 首曲目至預設播放清單${extra}`
          : `未新增任何曲目${extra}`,
        res.addedCount > 0 ? 'success' : 'error',
      );
    } catch (err) {
      onNotify((err as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleSubmitLink = async (e?: React.FormEvent, resolveMode: 'auto' | 'search' = 'auto') => {
    e?.preventDefault();
    if (locked || !editing) return;
    const query = linkInput.trim();
    if (!query) return;

    setResolving(true);
    setSearchResults(null);
    try {
      const res = await apiRequest<
        | { type: 'playlist'; playlist: PlaylistInspection }
        | { type: 'search'; results: PlaylistEntry[]; source?: 'youtube' | 'spotify' }
        | { type: 'track'; track: Track }
      >(`/api/guilds/${encodeURIComponent(guild.id)}/player/resolve`, {
        method: 'POST',
        body: JSON.stringify({ query, mode: resolveMode }),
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
        await addTracks([res.track]);
        setLinkInput('');
      }
    } catch (err) {
      onNotify((err as Error).message, 'error');
    } finally {
      setResolving(false);
    }
  };

  const handlePasteClipboard = async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (text) setLinkInput(text.trim());
    } catch {
      onNotify('瀏覽器未授權讀取剪貼簿，請直接按 Ctrl+V 貼上', 'error');
    }
  };

  const handleRemoveIds = async (ids: string[]) => {
    if (ids.length === 0) return;
    setBusy(true);
    try {
      const res = await apiRequest<DefaultPlaylistResponse & { removedCount: number }>(
        playlistUrl('remove'),
        {
          method: 'POST',
          body: JSON.stringify({ ids }),
        },
      );
      applyResponse(res);
      setSelectedIds((prev) => {
        const next = new Set(prev);
        for (const id of ids) next.delete(id);
        return next;
      });
      onNotify(`已移除 ${res.removedCount} 首預設清單曲目`, 'success');
    } catch (err) {
      onNotify((err as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleMove = async (from: number, to: number) => {
    setBusy(true);
    try {
      const res = await apiRequest<DefaultPlaylistResponse>(
        playlistUrl('move'),
        {
          method: 'POST',
          body: JSON.stringify({ from, to }),
        },
      );
      applyResponse(res);
    } catch (err) {
      onNotify((err as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleClear = async () => {
    if (tracks.length === 0) return;
    if (!window.confirm(`確定要清空「${editing?.name}」的 ${tracks.length} 首曲目嗎？`)) return;
    setBusy(true);
    try {
      const res = await apiRequest<DefaultPlaylistResponse & { removedCount: number }>(
        playlistUrl('clear'),
        { method: 'POST' },
      );
      applyResponse(res);
      setSelectedIds(new Set());
      onNotify(`已清空 ${res.removedCount} 首預設播放清單曲目`, 'success');
    } catch (err) {
      onNotify((err as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const handlePlayNow = async () => {
    setBusy(true);
    try {
      const res = await apiRequest<{ result: string; state: GuildPlayerSnapshot }>(
        playlistUrl('play'),
        {
          method: 'POST',
          body: JSON.stringify({
            voiceChannelId: playerState?.voiceChannelId || selectedVoiceId || undefined,
          }),
        },
      );
      onStateChange(res.state);
      const msgs: Record<string, { text: string; type: 'success' | 'error' }> = {
        started: { text: '已開始播放預設播放清單！', type: 'success' },
        already_playing_default: { text: '目前已經正在播放預設播放清單', type: 'success' },
        already_playing_user: {
          text: '目前正在播放使用者點歌，播完後會自動接續預設清單',
          type: 'success',
        },
        empty: { text: '預設播放清單目前為空，請先加入曲目', type: 'error' },
        disabled: { text: '請先開啟「啟用預設播放清單」開關', type: 'error' },
        not_connected: { text: '請先選擇並加入語音頻道', type: 'error' },
        no_humans: { text: '語音頻道內目前沒有成員', type: 'error' },
      };
      const info = msgs[res.result] ?? { text: '已送出播放請求', type: 'success' };
      onNotify(info.text, info.type);
    } catch (err) {
      onNotify((err as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const locked = loading || busy || resolving || savingSettings;
  const buttonStyle = 'rounded-xl bg-slate-800 hover:bg-slate-700 px-3 py-2 text-xs font-semibold text-slate-200 disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed';

  return (
    <div className="space-y-6 max-w-5xl">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-bold text-white flex items-center gap-2">
            <Radio className="h-5 w-5 text-indigo-400" />
            預設播放清單 — {guild.name}
          </h2>
          <p className="text-sm text-slate-400 mt-0.5">
            佇列播完後自動接播使用中的歌單。也可在 Discord「佇列管理」切換。
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {!playerState?.voiceChannelId && (
            <select
              value={selectedVoiceId}
              onChange={(e) => setSelectedVoiceId(e.target.value)}
              className="rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-200"
            >
              <option value="">選擇語音頻道...</option>
              {guild.voiceChannels.map((vc) => (
                <option key={vc.id} value={vc.id}>
                  🔊 {vc.name} ({vc.memberCount} 人)
                </option>
              ))}
            </select>
          )}
          <button
            type="button"
            disabled={locked || !isActive || !enabled || tracks.length === 0}
            onClick={() => void handlePlayNow()}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-xs font-semibold text-white cursor-pointer"
          >
            <Play className="h-4 w-4" />
            立即播放使用中的歌單
          </button>
        </div>
      </div>

      <section className="rounded-2xl border border-slate-700/80 bg-slate-900/80 p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h3 className="flex items-center gap-2 font-semibold text-white">
            <ListMusic className="h-5 w-5 text-indigo-400" />伺服器歌單
            <span className="text-xs font-normal text-slate-400">共 {playlists.length} 份</span>
          </h3>
          <div className="flex items-center gap-2 min-w-0 rounded-full bg-emerald-500/10 px-3 py-1.5 text-xs text-emerald-300">
            <Radio className="h-4 w-4 shrink-0" />
            <span className="truncate">使用中 · {playerState?.activeDefaultPlaylistName ?? '載入中'}</span>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex flex-1 min-w-48 items-center gap-3 text-sm text-slate-300">
            <span className="shrink-0">編輯中</span>
            <select
              className="min-w-0 w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-indigo-500"
              value={editingId}
              onChange={(e) => void loadData(e.target.value)}
              disabled={locked || !!dialog}
            >
              {playlists.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}（{p.trackCount} 首）{p.id === activeId ? ' · 使用中' : ''}
                </option>
              ))}
            </select>
          </label>
          <button className={buttonStyle} disabled={locked || !!dialog || !editing}
            onClick={() => { setDraftName(editing!.name); setDialog('rename'); }}>重新命名</button>
          <button className={buttonStyle + ' text-rose-300'} disabled={locked || !!dialog || !editing || isActive}
            title={isActive ? '請先切換至其他歌單' : '刪除這份歌單'}
            onClick={() => setDialog('delete')}>刪除歌單</button>
          <button className="inline-flex items-center gap-1 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold px-3 py-2 disabled:opacity-40 cursor-pointer"
            disabled={locked || !!dialog} onClick={() => { setDraftName(''); setDialog('create'); }}>
            <Plus className="h-4 w-4" />新增歌單
          </button>
        </div>
        {dialog ? (
          <form className="flex items-center flex-wrap gap-2 border-t border-slate-800 pt-4"
            onSubmit={(e) => { e.preventDefault(); void managePlaylist(dialog); }}>
            {dialog === 'delete' ? (
              <p className="flex-1 min-w-48 text-sm text-rose-300 break-all">
                確定刪除「{editing?.name}」和其中的 {tracks.length} 首曲目？此操作無法復原。
              </p>
            ) : (
              <input autoFocus required maxLength={80} aria-label="歌單名稱" placeholder="輸入歌單名稱"
                className="flex-1 min-w-48 rounded-xl bg-slate-950 border border-indigo-500/60 px-3 py-2 text-sm text-white"
                value={draftName} onChange={(e) => setDraftName(e.target.value)} />
            )}
            <button type="button" className={buttonStyle} disabled={busy} onClick={() => setDialog(null)}>取消</button>
            <button type="submit" disabled={busy || (dialog === 'delete' ? isActive : !draftName.trim())}
              className={`rounded-xl px-4 py-2 text-xs font-semibold text-white disabled:opacity-40 cursor-pointer ${dialog === 'delete' ? 'bg-rose-600' : 'bg-indigo-600'}`}>
              {dialog === 'delete' ? '確認刪除' : dialog === 'create' ? '建立歌單' : '儲存名稱'}
            </button>
          </form>
        ) : (
          <div className="flex flex-wrap justify-between items-center gap-2">
            <p className="text-xs text-slate-400">
              {isActive ? '目前正在編輯使用中的歌單。' : '編輯此歌單不會切換目前的播放來源。'}
              下方播放設定由所有歌單共用。
            </p>
            {!isActive && editing && (
              <button disabled={locked} onClick={() => void managePlaylist('activate')}
                className="rounded-xl bg-emerald-600 hover:bg-emerald-500 text-xs font-semibold text-white px-4 py-2 disabled:opacity-40 cursor-pointer">
                設為使用中
              </button>
            )}
          </div>
        )}
      </section>
      {/* Behavior Settings Card */}
      <div className="grid md:grid-cols-3 gap-4">
        <label className="flex items-center justify-between rounded-2xl border border-slate-800 bg-slate-900/70 p-4 cursor-pointer">
          <div className="pr-3">
            <div className="text-sm font-semibold text-white">啟用自動播放</div>
            <div className="text-xs text-slate-400 mt-0.5">
              無歌曲播放時自動從預設清單接播（/stop 後暫停直到下次播放）
            </div>
          </div>
          <input
            type="checkbox"
            disabled={savingSettings}
            checked={enabled}
            onChange={(e) => void updateSettings({ defaultPlaylistEnabled: e.target.checked })}
            className="h-5 w-5 accent-indigo-500 shrink-0 cursor-pointer"
          />
        </label>

        <div className="rounded-2xl border border-slate-800 bg-slate-900/70 p-4 flex flex-col justify-between gap-2">
          <div className="flex items-center gap-1.5 text-sm font-semibold text-white">
            <Shuffle className="h-4 w-4 text-indigo-400" />
            播放順序模式
          </div>
          <div className="grid grid-cols-2 gap-2">
            {(
              [
                { value: 'shuffle', label: '隨機播放' },
                { value: 'sequential', label: '依序循環' },
              ] as const
            ).map((opt) => (
              <button
                key={opt.value}
                type="button"
                disabled={savingSettings}
                onClick={() => void updateSettings({ defaultPlaylistMode: opt.value })}
                className={`py-1.5 rounded-xl text-xs font-semibold border transition cursor-pointer ${
                  mode === opt.value
                    ? 'bg-indigo-600/25 border-indigo-500/50 text-indigo-200'
                    : 'bg-slate-950/60 border-slate-800 text-slate-400 hover:text-white'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        <label className="flex items-center justify-between rounded-2xl border border-slate-800 bg-slate-900/70 p-4 cursor-pointer">
          <div className="pr-3">
            <div className="text-sm font-semibold text-white flex items-center gap-1.5">
              <Zap className="h-4 w-4 text-amber-400" />
              新點歌立即插播
            </div>
            <div className="text-xs text-slate-400 mt-0.5">
              {interruptOnRequest
                ? '有人點歌時立即中斷預設歌曲並播放點歌'
                : '等目前這首預設歌曲播完後再播放點歌'}
            </div>
          </div>
          <input
            type="checkbox"
            disabled={savingSettings}
            checked={interruptOnRequest}
            onChange={(e) =>
              void updateSettings({ defaultPlaylistInterruptOnRequest: e.target.checked })
            }
            className="h-5 w-5 accent-amber-500 shrink-0 cursor-pointer"
          />
        </label>
      </div>

      <fieldset disabled={loading || busy || !editing || !!dialog} className="space-y-6 min-w-0">
        {/* Add Track / Import Playlist Bar */}
        <form
          onSubmit={(e) => void handleSubmitLink(e, 'auto')}
          className="rounded-2xl border border-indigo-500/30 bg-slate-900/90 p-3 shadow-lg shadow-indigo-950/20"
        >
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative flex-1 min-w-[240px]">
              <Link2 className="h-4 w-4 text-indigo-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={linkInput}
                onChange={(e) => setLinkInput(e.target.value)}
                placeholder="貼上 YouTube / Spotify 連結、歌單網址，或輸入歌名加入預設清單..."
                className="w-full rounded-xl border border-slate-700/80 bg-slate-950/80 pl-10 pr-20 py-2.5 text-sm text-white placeholder-slate-500 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/25"
              />
              <button
                type="button"
                onClick={() => void handlePasteClipboard()}
                className="absolute right-2 top-1/2 -translate-y-1/2 inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-slate-300 cursor-pointer"
              >
                <ClipboardPaste className="h-3.5 w-3.5" />
                貼上
              </button>
            </div>

            <button
              type="button"
              disabled={resolving || !linkInput.trim()}
              onClick={() => void handleSubmitLink(undefined, 'search')}
              className="inline-flex items-center gap-1.5 px-3.5 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-xs font-semibold text-slate-200 cursor-pointer"
            >
              <Search className="h-4 w-4" />
              搜尋加入
            </button>

            <button
              type="submit"
              disabled={resolving || !linkInput.trim()}
              className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-xs font-semibold text-white cursor-pointer"
            >
              {resolving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}
              {resolving ? '解析中...' : '加入預設清單'}
            </button>
          </div>

          {searchResults && (
            <div className="mt-3 rounded-xl border border-slate-800 bg-slate-950/90 max-h-64 overflow-y-auto divide-y divide-slate-800/70">
              <div className="flex items-center justify-between px-3 py-2 text-xs text-slate-400">
                <span>搜尋結果（點擊即可加入預設播放清單）</span>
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
                    void addTracks([{ ...item, source: searchResultSource }]).then(() => {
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

        {/* Tracks Table */}
        <div className="rounded-2xl border border-slate-800 bg-slate-900/70 overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-800 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <ListMusic className="h-5 w-5 text-indigo-400" />
              <h3 className="font-semibold text-white break-all">{editing?.name || '預設歌單'}（{tracks.length} / 500 首）</h3>
            </div>
            <div className="flex items-center gap-2">
              {selectedIds.size > 0 && (
                <button
                  type="button"
                  onClick={() => void handleRemoveIds([...selectedIds])}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-rose-600 hover:bg-rose-500 text-xs font-semibold text-white cursor-pointer"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  移除已選 ({selectedIds.size})
                </button>
              )}
              {tracks.length > 0 && (
                <button
                  type="button"
                  onClick={() => void handleClear()}
                  className="px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs font-medium text-slate-300 cursor-pointer"
                >
                  清空這份歌單
                </button>
              )}
            </div>
          </div>

          {loading ? (
            <div className="p-10 text-center text-sm text-slate-400">載入預設播放清單中...</div>
          ) : tracks.length === 0 ? (
            <div className="p-10 text-center text-sm text-slate-500">
              目前尚未加入任何曲目。貼上音樂連結或 YouTube 播放清單網址即可開始建立本伺服器的預設電台！
            </div>
          ) : (
            <div className="divide-y divide-slate-800/70">
              {tracks.map((item, idx) => {
                const checked = selectedIds.has(item.id);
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
                        setSelectedIds((prev) => {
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
                        <span>新增者：{item.addedByName}</span>
                        {item.cacheState === 'cached' && (
                          <>
                            <span>•</span>
                            <span className="text-emerald-400">💾 已緩存</span>
                          </>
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
                        disabled={idx === tracks.length - 1}
                        onClick={() => void handleMove(idx, idx + 1)}
                        className="p-1.5 rounded-lg hover:bg-slate-700 disabled:opacity-30 text-slate-400 cursor-pointer"
                        title="下移"
                      >
                        <ArrowDown className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleRemoveIds([item.id])}
                        className="p-1.5 rounded-lg hover:bg-rose-600/30 text-slate-400 hover:text-rose-300 cursor-pointer"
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

      </fieldset>

      {/* Reuse Playlist Picker Modal for importing playlists */}
      {playlistModal && (
        <PlaylistPickerModal
          playlist={playlistModal}
          onClose={() => setPlaylistModal(null)}
          onConfirm={async (entries) => {
            await addTracks(
              entries.map((e) => ({ ...e, source: playlistModal.source })),
            );
            setPlaylistModal(null);
            setLinkInput('');
          }}
        />
      )}
    </div>
  );
};

import React, { useEffect, useState } from 'react';
import {
  ExternalLink,
  Globe,
  HardDrive,
  KeyRound,
  Radio,
  RefreshCw,
  Save,
  Shield,
  Trash2,
} from 'lucide-react';
import { apiRequest, formatBytes, formatDuration } from '../api';
import type {
  CacheStats,
  GlobalSettings,
  RpcActivityType,
  SpotifyCacheStats,
  SpotifyDaemonStatus,
} from '../types';

interface GlobalSettingsPageProps {
  onNotify: (msg: string, type?: 'success' | 'error') => void;
}

const SPOTIFY_STATE_LABELS: Record<SpotifyDaemonStatus['state'], { text: string; tone: string }> = {
  disabled: { text: '已停用', tone: 'bg-slate-800 text-slate-300 border-slate-700' },
  starting: { text: '初始化中...', tone: 'bg-sky-500/15 text-sky-300 border-sky-500/30' },
  awaiting_auth: {
    text: '等待 Spotify Premium OAuth 授權',
    tone: 'bg-amber-500/20 text-amber-200 border-amber-500/40',
  },
  ready: { text: '已就緒（無搶占下載模式）', tone: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40' },
  error: { text: '引擎異常', tone: 'bg-rose-500/20 text-rose-300 border-rose-500/40' },
};

export const GlobalSettingsPage: React.FC<GlobalSettingsPageProps> = ({ onNotify }) => {
  const [settings, setSettings] = useState<GlobalSettings | null>(null);
  const [cache, setCache] = useState<CacheStats | null>(null);
  const [spotifyStatus, setSpotifyStatus] = useState<SpotifyDaemonStatus | null>(null);
  const [spotifyCache, setSpotifyCache] = useState<SpotifyCacheStats | null>(null);
  const [spotifyCallbackInput, setSpotifyCallbackInput] = useState('');
  const [saving, setSaving] = useState(false);
  const [spotifyBusy, setSpotifyBusy] = useState(false);

  const loadAll = async () => {
    try {
      const [g, c, spSt, spCache] = await Promise.all([
        apiRequest<GlobalSettings>('/api/global/settings'),
        apiRequest<CacheStats>('/api/cache'),
        apiRequest<SpotifyDaemonStatus>('/api/spotify/status'),
        apiRequest<SpotifyCacheStats>('/api/spotify/cache'),
      ]);
      setSettings(g);
      setCache(c);
      setSpotifyStatus(spSt);
      setSpotifyCache(spCache);
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  };

  useEffect(() => {
    void loadAll();
  }, []);

  // Poll Spotify status periodically while awaiting headless device_auth pairing
  useEffect(() => {
    if (spotifyStatus?.state !== 'awaiting_auth' && spotifyStatus?.state !== 'starting') return;
    const timer = setInterval(() => {
      void apiRequest<SpotifyDaemonStatus>('/api/spotify/status')
        .then(setSpotifyStatus)
        .catch(() => undefined);
    }, 4000);
    return () => clearInterval(timer);
  }, [spotifyStatus?.state]);

  if (!settings || !cache) {
    return <div className="p-8 text-center text-slate-400">載入全域設定與緩存狀態中...</div>;
  }

  const update = <K extends keyof GlobalSettings>(key: K, val: GlobalSettings[K]) => {
    setSettings((prev) => (prev ? { ...prev, [key]: val } : prev));
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      const updated = await apiRequest<GlobalSettings>('/api/global/settings', {
        method: 'PUT',
        body: JSON.stringify(settings),
      });
      setSettings(updated);
      const [refreshedCache, refreshedSpCache, refreshedSpStatus] = await Promise.all([
        apiRequest<CacheStats>('/api/cache'),
        apiRequest<SpotifyCacheStats>('/api/spotify/cache'),
        apiRequest<SpotifyDaemonStatus>('/api/spotify/status'),
      ]);
      setCache(refreshedCache);
      setSpotifyCache(refreshedSpCache);
      setSpotifyStatus(refreshedSpStatus);
      onNotify('全域 RPC 與快取設定已儲存！', 'success');
    } catch (err) {
      onNotify((err as Error).message, 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleRestartSpotify = async () => {
    setSpotifyBusy(true);
    try {
      const res = await apiRequest<{ status: SpotifyDaemonStatus }>('/api/spotify/restart', {
        method: 'POST',
      });
      setSpotifyStatus(res.status);
      onNotify('已重新連線 Spotify 原生下載引擎', 'success');
    } catch (err) {
      onNotify((err as Error).message, 'error');
    } finally {
      setSpotifyBusy(false);
    }
  };

  const handleSubmitSpotifyCallback = async () => {
    const trimmed = spotifyCallbackInput.trim();
    if (!trimmed) {
      onNotify('請先貼上瀏覽器導向後的回呼網址或授權碼', 'error');
      return;
    }
    setSpotifyBusy(true);
    try {
      const res = await apiRequest<{ status: SpotifyDaemonStatus }>('/api/spotify/auth/callback', {
        method: 'POST',
        body: JSON.stringify({ callbackUrlOrCode: trimmed }),
      });
      setSpotifyStatus(res.status);
      setSpotifyCallbackInput('');
      onNotify('Spotify Premium OAuth 授權完成！後續將由內部播放器下載播放，不搶占帳號播放狀態。', 'success');
    } catch (err) {
      onNotify((err as Error).message, 'error');
    } finally {
      setSpotifyBusy(false);
    }
  };

  const handleResetSpotifyAuth = async () => {
    setSpotifyBusy(true);
    try {
      const res = await apiRequest<{ status: SpotifyDaemonStatus }>('/api/spotify/reset-auth', {
        method: 'POST',
      });
      setSpotifyStatus(res.status);
      setSpotifyCallbackInput('');
      onNotify('已清除 Spotify 憑證，請使用下方新的 OAuth 連結重新授權', 'success');
    } catch (err) {
      onNotify((err as Error).message, 'error');
    } finally {
      setSpotifyBusy(false);
    }
  };

  const handleClearSpotifyCache = async () => {
    setSpotifyBusy(true);
    try {
      const res = await apiRequest<{
        removedCount: number;
        freedFormatted: string;
        stats: SpotifyCacheStats;
      }>('/api/spotify/cache/clear', { method: 'POST' });
      setSpotifyCache(res.stats);
      onNotify(
        `已清理 ${res.removedCount} 首未受保護的 Spotify 快取曲目，釋放 ${res.freedFormatted}（不影響 YouTube 緩存）`,
        'success',
      );
    } catch (err) {
      onNotify((err as Error).message, 'error');
    } finally {
      setSpotifyBusy(false);
    }
  };

  const handleRefreshSpotify = async () => {
    setSpotifyBusy(true);
    try {
      const [spSt, spCache] = await Promise.all([
        apiRequest<SpotifyDaemonStatus>('/api/spotify/status'),
        apiRequest<SpotifyCacheStats>('/api/spotify/cache'),
      ]);
      setSpotifyStatus(spSt);
      setSpotifyCache(spCache);
    } catch (err) {
      onNotify((err as Error).message, 'error');
    } finally {
      setSpotifyBusy(false);
    }
  };

  const handleDeleteSpotifyCacheItem = async (trackKey: string) => {
    try {
      const res = await apiRequest<{ stats: SpotifyCacheStats }>(
        `/api/spotify/cache/${encodeURIComponent(trackKey)}`,
        { method: 'DELETE' },
      );
      setSpotifyCache(res.stats);
      onNotify('已刪除該筆 Spotify 快取檔案', 'success');
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  };

  const handlePrune = async () => {
    try {
      const res = await apiRequest<{ removedCount: number; freedFormatted: string; stats: CacheStats }>(
        '/api/cache/prune',
        { method: 'POST' },
      );
      setCache(res.stats);
      onNotify(`已清理 ${res.removedCount} 筆未使用緩存，釋放 ${res.freedFormatted}`, 'success');
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  };

  const handleDeleteCacheItem = async (trackKey: string) => {
    try {
      const res = await apiRequest<{ stats: CacheStats }>(
        `/api/cache/${encodeURIComponent(trackKey)}`,
        { method: 'DELETE' },
      );
      setCache(res.stats);
      onNotify('已刪除該筆緩存檔案', 'success');
    } catch (err) {
      onNotify((err as Error).message, 'error');
    }
  };

  const usagePct =
    cache.maxBytes > 0 ? Math.min(100, Math.round((cache.totalBytes / cache.maxBytes) * 100)) : 0;

  return (
    <div className="space-y-6 max-w-5xl">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-xl font-bold text-white">全域設定、Bot RPC 與本機音樂緩存</h2>
          <p className="text-sm text-slate-400">設定 Bot 活動狀態顯示與持久化 LRU 音訊預先緩存空間</p>
        </div>
        <button
          type="button"
          disabled={saving}
          onClick={() => void handleSave()}
          className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-sm font-semibold text-white cursor-pointer"
        >
          <Save className="h-4 w-4" />
          {saving ? '儲存中...' : '儲存全域設定'}
        </button>
      </div>

      {/* Web Public URL */}
      <section className="rounded-2xl border border-slate-800 bg-slate-900/70 p-5 space-y-3">
        <div className="flex items-center gap-2 text-sky-400 font-semibold">
          <Globe className="h-5 w-5" />
          網頁控制台對外公開網址 (Public URL)
        </div>
        <div>
          <label className="block text-xs text-slate-400 mb-1.5">
            供 Discord「⚙️ 設定」面板產生限時網頁登入連結使用（例如 `https://muse.example.com` 或 `http://your-ip:3000`，留空則回退使用環境變數 `WEB_PUBLIC_URL`）
          </label>
          <input
            type="url"
            value={settings.webPublicUrl}
            onChange={(e) => update('webPublicUrl', e.target.value)}
            placeholder="https://muse.example.com"
            className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
          />
        </div>
      </section>

      {/* Bot Presence RPC */}
      <section className="rounded-2xl border border-slate-800 bg-slate-900/70 p-5 space-y-4">
        <div className="flex items-center gap-2 text-indigo-400 font-semibold">
          <Radio className="h-5 w-5" />
          Bot Discord 活動狀態 (RPC Presence)
        </div>

        <label className="flex items-center justify-between rounded-xl border border-slate-800 bg-slate-950/50 px-4 py-3 cursor-pointer">
          <div>
            <div className="text-sm font-medium text-white">播放音樂時於 Bot 狀態顯示正在播放的歌曲</div>
            <div className="text-xs text-slate-400">關閉時將隱藏 Bot 的音樂播放活動狀態</div>
          </div>
          <input
            type="checkbox"
            checked={settings.rpcPresenceEnabled}
            onChange={(e) => update('rpcPresenceEnabled', e.target.checked)}
            className="h-5 w-5 accent-indigo-500"
          />
        </label>

        <div className="grid md:grid-cols-3 gap-4">
          <div>
            <label className="block text-xs text-slate-400 mb-1.5">活動類型</label>
            <select
              value={settings.rpcActivityType}
              onChange={(e) => update('rpcActivityType', e.target.value as RpcActivityType)}
              className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
            >
              <option value="Listening">正在聽 (Listening)</option>
              <option value="Playing">正在玩 (Playing)</option>
              <option value="Watching">正在看 (Watching)</option>
              <option value="Custom">自訂狀態 (Custom)</option>
            </select>
          </div>
          <div>
            <label className="block text-xs text-slate-400 mb-1.5">
              播放中範本（{'{title}'} / {'{author}'} / {'{guild}'} / {'{count}'}）
            </label>
            <input
              type="text"
              value={settings.rpcTemplate}
              onChange={(e) => update('rpcTemplate', e.target.value)}
              className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
            />
          </div>
          <div>
            <label className="block text-xs text-slate-400 mb-1.5">閒置狀態文字</label>
            <input
              type="text"
              value={settings.rpcIdleText}
              onChange={(e) => update('rpcIdleText', e.target.value)}
              className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
            />
          </div>
        </div>
      </section>

      {/* Pre-cache & Storage Quota */}
      <section className="rounded-2xl border border-slate-800 bg-slate-900/70 p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-emerald-400 font-semibold">
            <HardDrive className="h-5 w-5" />
            持久化音樂預先緩存 (LRU)
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void loadAll()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs text-slate-200 cursor-pointer"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              重新整理
            </button>
            <button
              type="button"
              onClick={() => void handlePrune()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-rose-600/20 hover:bg-rose-600/30 border border-rose-500/30 text-xs font-semibold text-rose-300 cursor-pointer"
            >
              <Trash2 className="h-3.5 w-3.5" />
              清理未使用緩存
            </button>
          </div>
        </div>

        {/* Storage meter */}
        <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-4">
          <div className="flex flex-wrap items-center justify-between text-xs text-slate-300 mb-2">
            <span>
              已使用 <strong>{formatBytes(cache.totalBytes)}</strong> / {formatBytes(cache.maxBytes)} ({usagePct}%)
            </span>
            <span>
              已緩存 <strong>{cache.fileCount}</strong> 首 • 背景下載中 {cache.activeDownloads} / 排隊 {cache.pendingDownloads}
            </span>
          </div>
          <div className="h-2.5 rounded-full bg-slate-800 overflow-hidden">
            <div
              className={`h-full rounded-full transition-all ${
                usagePct > 85 ? 'bg-amber-500' : 'bg-emerald-500'
              }`}
              style={{ width: `${usagePct}%` }}
            />
          </div>
        </div>

        <div className="grid md:grid-cols-3 gap-4">
          <label className="flex items-center justify-between rounded-xl border border-slate-800 bg-slate-950/50 px-4 py-3 cursor-pointer">
            <div>
              <div className="text-sm font-medium text-white">啟用預先緩存</div>
              <div className="text-xs text-slate-400">加入佇列即背景下載</div>
            </div>
            <input
              type="checkbox"
              checked={settings.cacheEnabled}
              onChange={(e) => update('cacheEnabled', e.target.checked)}
              className="h-5 w-5 accent-emerald-500"
            />
          </label>
          <div>
            <label className="block text-xs text-slate-400 mb-1.5">磁碟容量上限 (MB)</label>
            <input
              type="number"
              min={64}
              max={102400}
              value={settings.cacheMaxSizeMb}
              onChange={(e) => update('cacheMaxSizeMb', Number(e.target.value))}
              className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
            />
          </div>
          <div>
            <label className="block text-xs text-slate-400 mb-1.5">同時預先緩存數量 (1-8)</label>
            <input
              type="number"
              min={1}
              max={8}
              value={settings.precacheConcurrency}
              onChange={(e) => update('precacheConcurrency', Number(e.target.value))}
              className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
            />
          </div>
        </div>

        <div>
          <label className="block text-xs text-slate-400 mb-1.5">
            yt-dlp Cookies 檔案路徑（選填，例如 `/home/container/data/cookies.txt`）
          </label>
          <input
            type="text"
            value={settings.ytdlpCookiesPath}
            onChange={(e) => update('ytdlpCookiesPath', e.target.value)}
            placeholder="留空則不使用 cookies"
            className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
          />
        </div>

        {/* Cached entries table */}
        <div className="rounded-xl border border-slate-800 overflow-hidden">
          <div className="max-h-80 overflow-y-auto divide-y divide-slate-800/70">
            {cache.entries.length === 0 ? (
              <div className="p-6 text-center text-sm text-slate-500">目前尚無任何緩存檔案</div>
            ) : (
              cache.entries.map((entry) => (
                <div
                  key={entry.trackKey}
                  className="px-4 py-2.5 flex items-center gap-3 hover:bg-slate-800/40"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-medium text-slate-100 truncate">
                        {entry.title}
                      </span>
                      {entry.isProtected && (
                        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-indigo-500/20 text-indigo-300 border border-indigo-500/30">
                          <Shield className="h-2.5 w-2.5" />
                          佇列保護中
                        </span>
                      )}
                      {entry.loudness && (
                        <span className="px-1.5 py-0.5 rounded text-[10px] font-mono bg-emerald-500/15 text-emerald-300">
                          {entry.loudness.inputI.toFixed(1)} LUFS
                        </span>
                      )}
                    </div>
                    <div className="text-xs text-slate-400 truncate">
                      {entry.author} • {formatDuration(entry.durationSec)} •{' '}
                      {formatBytes(entry.fileSizeBytes)}
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={entry.isProtected}
                    onClick={() => void handleDeleteCacheItem(entry.trackKey)}
                    className="p-1.5 rounded-lg hover:bg-rose-500/20 disabled:opacity-30 text-slate-400 hover:text-rose-400 cursor-pointer"
                    title={entry.isProtected ? '佇列或播放中曲目受保護' : '刪除此緩存'}
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
              ))
            )}
          </div>
        </div>
      </section>

      {/* Spotify Native Download Engine & Independent Spotify Cache */}
      <section className="rounded-2xl border border-emerald-500/25 bg-slate-900/70 p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-emerald-400 font-semibold">
            <Radio className="h-5 w-5" />
            Spotify 原生下載引擎（不搶占帳號播放狀態）與獨立快取 (`data/spotify-cache`)
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={spotifyBusy}
              onClick={() => void handleRefreshSpotify()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-xs text-slate-200 cursor-pointer"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              重新整理
            </button>
            <button
              type="button"
              disabled={spotifyBusy}
              onClick={() => void handleRestartSpotify()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-xs text-slate-200 cursor-pointer"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              重新連線
            </button>
            <button
              type="button"
              disabled={spotifyBusy}
              onClick={() => void handleResetSpotifyAuth()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-amber-500/15 hover:bg-amber-500/25 disabled:opacity-50 text-xs text-amber-300 border border-amber-500/30 cursor-pointer"
            >
              <KeyRound className="h-3.5 w-3.5" />
              清除憑證重登
            </button>
            <button
              type="button"
              disabled={spotifyBusy}
              onClick={() => void handleClearSpotifyCache()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-rose-500/15 hover:bg-rose-500/25 disabled:opacity-50 text-xs text-rose-300 border border-rose-500/30 cursor-pointer"
            >
              <Trash2 className="h-3.5 w-3.5" />
              清理未使用 Spotify 快取
            </button>
          </div>
        </div>

        {spotifyStatus && (
          <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-4 space-y-3">
            <div className="flex flex-wrap items-center gap-2.5 text-sm">
              <span
                className={`px-2.5 py-0.5 rounded-lg text-xs font-semibold border ${
                  SPOTIFY_STATE_LABELS[spotifyStatus.state].tone
                }`}
              >
                {SPOTIFY_STATE_LABELS[spotifyStatus.state].text}
              </span>
              <span className="text-slate-300">
                下載音質：<strong className="text-white">{spotifyStatus.bitrate} kbps</strong>（下載完成後交由內部播放器統一播放）
              </span>
              {spotifyStatus.accountUsername && (
                <span className="text-xs text-emerald-300">
                  帳號：{spotifyStatus.accountUsername}
                </span>
              )}
            </div>

            {spotifyStatus.state === 'awaiting_auth' && (
              <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3.5 text-xs text-amber-200 space-y-2.5">
                <div className="font-semibold">
                  請使用 Spotify Premium 帳號完成一次 OAuth 授權（本機瀏覽器會自動回呼；遠端伺服器請複製導向後的 `http://127.0.0.1:8898/login?code=...` 網址貼回下方）：
                </div>
                {spotifyStatus.authUrl && (
                  <a
                    href={spotifyStatus.authUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-semibold"
                  >
                    <ExternalLink className="h-3.5 w-3.5 shrink-0" />
                    開啟 Spotify OAuth 授權頁面
                  </a>
                )}
                <div className="flex flex-col sm:flex-row gap-2">
                  <input
                    type="text"
                    value={spotifyCallbackInput}
                    onChange={(e) => setSpotifyCallbackInput(e.target.value)}
                    placeholder="貼上導向後的完整網址 (http://127.0.0.1:8898/login?code=...) 或純授權碼"
                    className="flex-1 rounded-xl border border-amber-500/30 bg-slate-950 px-3 py-2 text-xs text-white"
                  />
                  <button
                    type="button"
                    disabled={spotifyBusy}
                    onClick={() => void handleSubmitSpotifyCallback()}
                    className="px-4 py-2 rounded-xl bg-amber-500 hover:bg-amber-400 disabled:opacity-50 text-xs font-semibold text-slate-950 cursor-pointer shrink-0"
                  >
                    完成授權
                  </button>
                </div>
              </div>
            )}

            {spotifyStatus.lastError && (
              <div className="text-xs text-rose-300">{spotifyStatus.lastError}</div>
            )}
          </div>
        )}

        {spotifyCache && (
          <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-4">
            <div className="flex flex-wrap items-center justify-between text-xs text-slate-300 mb-2">
              <span>
                已使用 <strong>{formatBytes(spotifyCache.totalBytes)}</strong> /{' '}
                {formatBytes(spotifyCache.maxBytes)} (
                {spotifyCache.maxBytes > 0
                  ? Math.min(100, Math.round((spotifyCache.totalBytes / spotifyCache.maxBytes) * 100))
                  : 0}
                %)
              </span>
              <span>
                已快取 <strong>{spotifyCache.fileCount}</strong> 首 • 背景下載中{' '}
                {spotifyCache.activeDownloads} / 排隊 {spotifyCache.pendingDownloads}
              </span>
            </div>
            <div className="h-2.5 rounded-full bg-slate-800 overflow-hidden">
              <div
                className="h-full rounded-full bg-emerald-500 transition-all"
                style={{
                  width: `${
                    spotifyCache.maxBytes > 0
                      ? Math.min(100, Math.round((spotifyCache.totalBytes / spotifyCache.maxBytes) * 100))
                      : 0
                  }%`,
                }}
              />
            </div>
          </div>
        )}

        <div className="grid md:grid-cols-2 gap-4">
          <label className="flex items-center justify-between rounded-xl border border-slate-800 bg-slate-950/50 px-4 py-3 cursor-pointer">
            <div>
              <div className="text-sm font-medium text-white">啟用 Spotify 持久化快取</div>
              <div className="text-xs text-slate-400">
                加入佇列即背景下載並保留於 data/spotify-cache（關閉時播完自動清理暫存）
              </div>
            </div>
            <input
              type="checkbox"
              checked={settings.spotifyCacheEnabled}
              onChange={(e) => update('spotifyCacheEnabled', e.target.checked)}
              className="h-5 w-5 accent-emerald-500"
            />
          </label>
          <div>
            <label className="block text-xs text-slate-400 mb-1.5">
              Spotify 快取容量上限 (MB，獨立於 YouTube 緩存)
            </label>
            <input
              type="number"
              min={64}
              max={102400}
              value={settings.spotifyCacheMaxSizeMb}
              onChange={(e) => update('spotifyCacheMaxSizeMb', Number(e.target.value))}
              className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
            />
          </div>
        </div>

        {/* Spotify cached entries table */}
        {spotifyCache && (
          <div className="rounded-xl border border-slate-800 overflow-hidden">
            <div className="max-h-80 overflow-y-auto divide-y divide-slate-800/70">
              {spotifyCache.entries.length === 0 ? (
                <div className="p-6 text-center text-sm text-slate-500">
                  目前尚無任何 Spotify 快取檔案（點播 Spotify 曲目後將自動下載至 data/spotify-cache）
                </div>
              ) : (
                spotifyCache.entries.map((entry) => (
                  <div
                    key={entry.trackKey}
                    className="px-4 py-2.5 flex items-center gap-3 hover:bg-slate-800/40"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="text-sm font-medium text-slate-100 truncate">
                          {entry.title}
                        </span>
                        <span className="px-1.5 py-0.5 rounded text-[10px] font-mono bg-emerald-500/15 text-emerald-300 border border-emerald-500/25 shrink-0">
                          Spotify
                        </span>
                        {entry.isProtected && (
                          <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-indigo-500/20 text-indigo-300 border border-indigo-500/30">
                            <Shield className="h-2.5 w-2.5" />
                            佇列保護中
                          </span>
                        )}
                        {entry.loudness && (
                          <span className="px-1.5 py-0.5 rounded text-[10px] font-mono bg-emerald-500/15 text-emerald-300">
                            {entry.loudness.inputI.toFixed(1)} LUFS
                          </span>
                        )}
                      </div>
                      <div className="text-xs text-slate-400 truncate">
                        {entry.author} • {formatDuration(entry.durationSec)} •{' '}
                        {formatBytes(entry.fileSizeBytes)}
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={entry.isProtected}
                      onClick={() => void handleDeleteSpotifyCacheItem(entry.trackKey)}
                      className="p-1.5 rounded-lg hover:bg-rose-500/20 disabled:opacity-30 text-slate-400 hover:text-rose-400 cursor-pointer"
                      title={entry.isProtected ? '佇列或播放中曲目受保護' : '刪除此 Spotify 快取檔案'}
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>
        )}
      </section>
    </div>
  );
};

import React, { useEffect, useRef, useState } from 'react';
import { io, type Socket } from 'socket.io-client';
import {
  Clock,
  Disc3,
  Globe,
  ListMusic,
  LogOut,
  Music,
  RefreshCw,
  ScrollText,
  Settings,
  UserCheck,
} from 'lucide-react';
import { apiRequest, onUnauthorized } from './api';
import { DefaultPlaylistPage } from './pages/DefaultPlaylistPage';
import { GlobalSettingsPage } from './pages/GlobalSettingsPage';
import { GuildSettingsPage } from './pages/GuildSettingsPage';
import { LoginPage } from './pages/LoginPage';
import { LogsPage } from './pages/LogsPage';
import { PlayerPage } from './pages/PlayerPage';
import type {
  ActionLogEntry,
  AuthSessionInfo,
  GuildPlayerSnapshot,
  GuildSummary,
  PlatformStatusInfo,
} from './types';

type Tab = 'player' | 'default-playlist' | 'guild-settings' | 'global' | 'logs';

function formatRemaining(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

export function App() {
  const [authChecked, setAuthChecked] = useState(false);
  const [session, setSession] = useState<AuthSessionInfo | null>(null);
  const [loginError, setLoginError] = useState<string>('');
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [botInfo, setBotInfo] = useState<{
    ready: boolean;
    tag: string | null;
    platforms?: PlatformStatusInfo[];
  }>({
    ready: false,
    tag: null,
    platforms: [],
  });
  const [guilds, setGuilds] = useState<GuildSummary[]>([]);
  const [selectedGuildId, setSelectedGuildId] = useState<string>('');
  const [playerState, setPlayerState] = useState<GuildPlayerSnapshot | null>(null);
  const [liveLogs, setLiveLogs] = useState<ActionLogEntry[]>([]);
  const [tab, setTab] = useState<Tab>('player');
  const [toast, setToast] = useState<{ msg: string; type: 'success' | 'error' } | null>(null);
  const socketRef = useRef<Socket | null>(null);

  const authenticated = Boolean(session?.authenticated);
  const isGuildScoped = session?.scope === 'guild';

  const notify = (msg: string, type: 'success' | 'error' = 'success') => {
    setToast({ msg, type });
    setTimeout(() => {
      setToast((cur) => (cur?.msg === msg ? null : cur));
    }, 3500);
  };

  const checkAuth = async () => {
    try {
      const me = await apiRequest<AuthSessionInfo>('/api/auth/me');
      setSession(me.authenticated ? me : null);
      if (me.authenticated && me.scope === 'guild' && me.guildId) {
        setSelectedGuildId(me.guildId);
        setTab((cur) => (cur === 'global' ? 'player' : cur));
      }
    } catch {
      setSession(null);
    } finally {
      setAuthChecked(true);
    }
  };

  const loadGuilds = async () => {
    try {
      const [bot, g] = await Promise.all([
        apiRequest<{ ready: boolean; tag: string | null; platforms?: PlatformStatusInfo[] }>('/api/bot'),
        apiRequest<{ guilds: GuildSummary[] }>('/api/guilds'),
      ]);
      setBotInfo(bot);
      setGuilds(g.guilds);
      if (session?.scope === 'guild' && session.guildId) {
        setSelectedGuildId(session.guildId);
      } else if (!selectedGuildId && g.guilds[0]?.id) {
        setSelectedGuildId(g.guilds[0].id);
      }
    } catch (err) {
      notify((err as Error).message, 'error');
    }
  };

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('authError') === 'expired') {
      setLoginError('此限時登入連結已過期或無效，請重新從 Discord「⚙️ 設定」或 Fluxer `!web` 指令產生新連結，或使用管理員密碼登入。');
      params.delete('authError');
      const nextQuery = params.toString();
      const nextUrl = `${window.location.pathname}${nextQuery ? `?${nextQuery}` : ''}${window.location.hash}`;
      window.history.replaceState({}, '', nextUrl);
    }
    void checkAuth();
  }, []);

  useEffect(() => {
    return onUnauthorized(() => {
      setSession(null);
      setLoginError('登入工作階段已過期，請重新從 Discord「⚙️ 設定」/ Fluxer `!web` 取得限時連結，或使用管理員密碼登入。');
    });
  }, []);

  useEffect(() => {
    if (!isGuildScoped || !session?.expiresAt) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      const cur = Date.now();
      setNowMs(cur);
      if (session.expiresAt && cur >= session.expiresAt) {
        setSession(null);
        setLoginError('限時登入已到期，請重新從 Discord「⚙️ 設定」面板產生新連結。');
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [isGuildScoped, session?.expiresAt]);

  useEffect(() => {
    if (!authenticated) return;
    void loadGuilds();

    const socket = io({ withCredentials: true });
    socketRef.current = socket;

    socket.on('player:state', (snap: GuildPlayerSnapshot) => {
      setPlayerState((cur) => (cur && cur.guildId !== snap.guildId ? cur : snap));
    });

    socket.on('action:log', (entry: ActionLogEntry) => {
      setLiveLogs((prev) => [entry, ...prev].slice(0, 100));
    });

    socket.on('connect_error', (err) => {
      if (err.message === 'UNAUTHORIZED') {
        setSession(null);
        setLoginError('登入工作階段已過期，請重新登入。');
      }
    });

    return () => {
      socket.disconnect();
      socketRef.current = null;
    };
  }, [authenticated]);

  useEffect(() => {
    if (!authenticated || !selectedGuildId) return;
    socketRef.current?.emit('guild:subscribe', selectedGuildId);
    void apiRequest<GuildPlayerSnapshot>(`/api/guilds/${encodeURIComponent(selectedGuildId)}/state`)
      .then(setPlayerState)
      .catch(() => undefined);
  }, [authenticated, selectedGuildId]);

  const handleLogout = async () => {
    await apiRequest('/api/auth/logout', { method: 'POST' });
    setSession(null);
    setLoginError('');
  };

  if (!authChecked) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-950 text-slate-400">
        載入中...
      </div>
    );
  }

  if (!authenticated) {
    return (
      <LoginPage
        initialError={loginError}
        onSuccess={() => {
          setLoginError('');
          void checkAuth();
        }}
      />
    );
  }

  const activeGuild = guilds.find((g) => g.id === selectedGuildId) ?? null;

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col lg:flex-row">
      {/* Sidebar */}
      <aside className="w-full lg:w-72 shrink-0 border-b lg:border-b-0 lg:border-r border-slate-800/80 bg-slate-900/60 flex flex-col">
        <div className="p-5 border-b border-slate-800/80 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="h-10 w-10 rounded-xl bg-indigo-500/15 border border-indigo-500/30 flex items-center justify-center">
              <Disc3 className="h-6 w-6 text-indigo-400" />
            </div>
            <div>
              <h1 className="font-bold text-white leading-tight">Discord Muse</h1>
              <div className="text-xs text-slate-400 space-y-0.5 mt-0.5">
                {botInfo.platforms && botInfo.platforms.some((p) => p.enabled) ? (
                  botInfo.platforms
                    .filter((p) => p.enabled)
                    .map((p) => (
                      <div key={p.platform} className="flex items-center gap-1.5">
                        <span
                          className={`h-2 w-2 rounded-full ${
                            p.ready ? 'bg-emerald-400' : 'bg-amber-400'
                          }`}
                        />
                        <span className="truncate max-w-[140px]">
                          {p.platform === 'fluxer' ? 'Fluxer' : 'Discord'}:{' '}
                          {p.ready ? p.tag ?? '已連線' : '未連線'}
                        </span>
                      </div>
                    ))
                ) : (
                  <div className="flex items-center gap-1.5">
                    <span
                      className={`h-2 w-2 rounded-full ${
                        botInfo.ready ? 'bg-emerald-400' : 'bg-amber-400'
                      }`}
                    />
                    {botInfo.ready ? botInfo.tag : '尚未連線'}
                  </div>
                )}
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void loadGuilds()}
            title="重新整理伺服器列表"
            className="p-2 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer"
          >
            <RefreshCw className="h-4 w-4" />
          </button>
        </div>

        {/* Guild Switcher */}
        <div className="p-4 border-b border-slate-800/80">
          <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 mb-2">
            伺服器清單 ({guilds.length})
          </div>
          {guilds.length === 0 ? (
            <div className="text-xs text-slate-500 py-2">
              尚未偵測到伺服器，請確認已設定 DISCORD_TOKEN 或 FLUXER_TOKEN 並邀請機器人加入伺服器。
            </div>
          ) : (
            <div className="space-y-1 max-h-48 overflow-y-auto">
              {guilds.map((g) => {
                const selected = g.id === selectedGuildId;
                const isFluxer = g.platform === 'fluxer';
                return (
                  <button
                    key={g.id}
                    type="button"
                    onClick={() => setSelectedGuildId(g.id)}
                    className={`w-full flex items-center gap-2.5 px-3 py-2 rounded-xl text-left transition cursor-pointer ${
                      selected
                        ? 'bg-indigo-600/20 border border-indigo-500/40 text-white'
                        : 'hover:bg-slate-800/60 text-slate-300 border border-transparent'
                    }`}
                  >
                    {g.iconUrl ? (
                      <img src={g.iconUrl} alt="" className="h-7 w-7 rounded-lg object-cover shrink-0" />
                    ) : (
                      <div className="h-7 w-7 rounded-lg bg-slate-800 flex items-center justify-center text-xs font-bold shrink-0">
                        {g.name.slice(0, 1)}
                      </div>
                    )}
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="text-sm font-medium truncate">{g.name}</span>
                        <span
                          className={`px-1.5 py-0.2 rounded text-[10px] font-semibold shrink-0 border ${
                            isFluxer
                              ? 'bg-cyan-500/15 text-cyan-300 border-cyan-500/30'
                              : 'bg-indigo-500/15 text-indigo-300 border-indigo-500/30'
                          }`}
                        >
                          {isFluxer ? 'Fluxer' : 'Discord'}
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-400 truncate">
                        {g.currentTrackTitle || (g.voiceChannelName ? `🔊 ${g.voiceChannelName}` : '待機中')}
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* Navigation */}
        <nav className="p-3 space-y-1 flex-1">
          {(
            [
              { id: 'player', label: '播放狀態控制', icon: Music },
              { id: 'default-playlist', label: '預設播放清單', icon: ListMusic },
              { id: 'guild-settings', label: '伺服器設定', icon: Settings },
              { id: 'logs', label: '操作紀錄', icon: ScrollText },
              ...(!isGuildScoped
                ? [{ id: 'global' as const, label: '全域 / RPC / 緩存', icon: Globe }]
                : []),
            ] as const
          ).map((item) => {
            const Icon = item.icon;
            const active = tab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setTab(item.id)}
                className={`w-full flex items-center gap-3 px-3.5 py-2.5 rounded-xl text-sm font-medium transition cursor-pointer ${
                  active
                    ? 'bg-indigo-600 text-white shadow-md shadow-indigo-900/40'
                    : 'text-slate-300 hover:bg-slate-800/70 hover:text-white'
                }`}
              >
                <Icon className="h-4 w-4" />
                {item.label}
              </button>
            );
          })}
        </nav>

        <div className="p-3 border-t border-slate-800/80 space-y-2">
          {isGuildScoped && session && (
            <div className="rounded-xl border border-indigo-500/30 bg-indigo-500/10 px-3 py-2 text-xs">
              <div className="flex items-center gap-1.5 text-indigo-200 font-medium truncate">
                <UserCheck className="h-3.5 w-3.5 shrink-0 text-indigo-400" />
                <span className="truncate">{session.actorName}</span>
              </div>
              {session.expiresAt && (
                <div className="flex items-center gap-1.5 text-slate-300 mt-1 font-mono text-[11px]">
                  <Clock className="h-3 w-3 shrink-0 text-amber-400" />
                  <span>限時存取 • 剩餘 {formatRemaining(session.expiresAt - nowMs)}</span>
                </div>
              )}
            </div>
          )}
          <button
            type="button"
            onClick={() => void handleLogout()}
            className="w-full flex items-center justify-center gap-2 px-3 py-2 rounded-xl bg-slate-800/70 hover:bg-slate-800 text-xs font-medium text-slate-300 cursor-pointer"
          >
            <LogOut className="h-3.5 w-3.5" />
            登出控制台
          </button>
        </div>
      </aside>

      {/* Main Content */}
      <main className="flex-1 min-w-0 p-5 lg:p-8 overflow-y-auto">
        {tab === 'global' && !isGuildScoped ? (
          <GlobalSettingsPage onNotify={notify} />
        ) : !activeGuild ? (
          <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-10 text-center max-w-xl mx-auto mt-10">
            <Disc3 className="h-12 w-12 text-slate-600 mx-auto mb-3" />
            <h2 className="text-lg font-bold text-white">尚未選擇伺服器</h2>
            <p className="text-sm text-slate-400 mt-1">
              請先於 `.env` 或 Calagopus 環境變數設定 `DISCORD_TOKEN` 並邀請機器人進入伺服器；你仍可切換至「全域 / RPC / 緩存」調整全域參數。
            </p>
          </div>
        ) : tab === 'player' ? (
          <PlayerPage
            guild={activeGuild}
            state={playerState}
            onStateChange={setPlayerState}
            onNotify={notify}
          />
        ) : tab === 'default-playlist' ? (
          <DefaultPlaylistPage
            key={activeGuild.id}
            guild={activeGuild}
            playerState={playerState}
            onStateChange={setPlayerState}
            onNotify={notify}
          />
        ) : tab === 'guild-settings' ? (
          <GuildSettingsPage guild={activeGuild} onNotify={notify} />
        ) : (
          <LogsPage guild={activeGuild} liveLogs={liveLogs} onNotify={notify} />
        )}
      </main>

      {/* Toast */}
      {toast && (
        <div
          className={`fixed bottom-5 right-5 z-50 px-4 py-3 rounded-xl shadow-2xl border text-sm font-medium ${
            toast.type === 'error'
              ? 'bg-rose-950/95 border-rose-500/40 text-rose-200'
              : 'bg-emerald-950/95 border-emerald-500/40 text-emerald-200'
          }`}
        >
          {toast.msg}
        </div>
      )}
    </div>
  );
}
export default App;

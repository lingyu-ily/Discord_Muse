import React, { useEffect, useState } from 'react';
import { RefreshCw, ScrollText, Search } from 'lucide-react';
import { apiRequest } from '../api';
import type { ActionLogEntry, ActionSource, GuildSummary } from '../types';

interface LogsPageProps {
  guild: GuildSummary;
  liveLogs: ActionLogEntry[];
  onNotify: (msg: string, type?: 'success' | 'error') => void;
}

const SOURCE_STYLE: Record<ActionSource, { label: string; cls: string }> = {
  discord: { label: 'Discord', cls: 'bg-indigo-500/20 text-indigo-300 border-indigo-500/30' },
  fluxer: { label: 'Fluxer', cls: 'bg-cyan-500/20 text-cyan-300 border-cyan-500/30' },
  web: { label: '網頁後台', cls: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/30' },
  system: { label: '系統', cls: 'bg-amber-500/20 text-amber-300 border-amber-500/30' },
};

export const LogsPage: React.FC<LogsPageProps> = ({ guild, liveLogs, onNotify }) => {
  const [logs, setLogs] = useState<ActionLogEntry[]>([]);
  const [source, setSource] = useState<'all' | ActionSource>('all');
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(false);

  const loadLogs = async () => {
    setLoading(true);
    try {
      const qs = new URLSearchParams({ limit: '100', source, search });
      const res = await apiRequest<{ logs: ActionLogEntry[] }>(
        `/api/guilds/${encodeURIComponent(guild.id)}/logs?${qs.toString()}`,
      );
      setLogs(res.logs);
    } catch (err) {
      onNotify((err as Error).message, 'error');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadLogs();
  }, [guild.id, source]);

  // Merge newly streamed logs cleanly
  const merged = React.useMemo(() => {
    const map = new Map<number, ActionLogEntry>();
    for (const item of liveLogs) {
      if (item.guildId !== guild.id) continue;
      if (source !== 'all' && item.source !== source) continue;
      if (
        search.trim() &&
        !`${item.actorName} ${item.action} ${item.details}`
          .toLowerCase()
          .includes(search.trim().toLowerCase())
      ) {
        continue;
      }
      map.set(item.id, item);
    }
    for (const item of logs) map.set(item.id, item);
    return [...map.values()].sort((a, b) => b.id - a.id);
  }, [logs, liveLogs, guild.id, source, search]);

  return (
    <div className="space-y-4 max-w-5xl">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <ScrollText className="h-5 w-5 text-indigo-400" />
          <h2 className="text-xl font-bold text-white">操作紀錄 — {guild.name}</h2>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search className="h-4 w-4 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && void loadLogs()}
              placeholder="搜尋操作者或內容..."
              className="rounded-xl border border-slate-700 bg-slate-950 pl-9 pr-3 py-1.5 text-sm text-white"
            />
          </div>
          <select
            value={source}
            onChange={(e) => setSource(e.target.value as 'all' | ActionSource)}
            className="rounded-xl border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-slate-200"
          >
            <option value="all">所有來源</option>
            <option value="discord">Discord</option>
            <option value="fluxer">Fluxer</option>
            <option value="web">網頁後台</option>
            <option value="system">系統事件</option>
          </select>
          <button
            type="button"
            onClick={() => void loadLogs()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs text-slate-200 cursor-pointer"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            重整
          </button>
        </div>
      </div>

      <div className="rounded-2xl border border-slate-800 bg-slate-900/70 overflow-hidden divide-y divide-slate-800/70">
        {merged.length === 0 ? (
          <div className="p-10 text-center text-sm text-slate-500">尚無符合條件的操作紀錄</div>
        ) : (
          merged.map((entry) => {
            const badge = SOURCE_STYLE[entry.source] ?? SOURCE_STYLE.system;
            return (
              <div key={entry.id} className="px-4 py-3 flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className={`px-2 py-0.5 rounded-md text-[11px] font-semibold border ${badge.cls}`}>
                      {badge.label}
                    </span>
                    <span className="text-sm font-semibold text-white">{entry.actorName}</span>
                    <span className="text-xs font-medium text-indigo-300">{entry.action}</span>
                  </div>
                  <p className="text-xs text-slate-300 mt-1 break-words">{entry.details}</p>
                </div>
                <span className="text-xs font-mono text-slate-500 shrink-0">
                  {new Date(entry.createdAt).toLocaleString('zh-TW')}
                </span>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
};

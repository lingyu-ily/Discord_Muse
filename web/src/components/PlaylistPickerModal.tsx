import React, { useMemo, useState } from 'react';
import { CheckSquare, ListMusic, Music, Search, Square, X } from 'lucide-react';
import { formatDuration } from '../api';
import type { PlaylistEntry, PlaylistInspection } from '../types';

interface PlaylistPickerModalProps {
  playlist: PlaylistInspection;
  onClose: () => void;
  onConfirm: (entries: PlaylistEntry[]) => Promise<void>;
}

export const PlaylistPickerModal: React.FC<PlaylistPickerModalProps> = ({
  playlist,
  onClose,
  onConfirm,
}) => {
  const [filter, setFilter] = useState('');
  const [selected, setSelected] = useState<Set<number>>(() => {
    const init = new Set<number>();
    if (playlist.currentEntryIndex !== null) {
      init.add(playlist.currentEntryIndex);
    }
    return init;
  });
  const [submitting, setSubmitting] = useState(false);

  const filteredEntries = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return playlist.entries;
    return playlist.entries.filter(
      (e) => e.title.toLowerCase().includes(q) || e.author.toLowerCase().includes(q),
    );
  }, [playlist.entries, filter]);

  const toggleIndex = (idx: number) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });
  };

  const selectAllFiltered = () => {
    setSelected(new Set(filteredEntries.map((e) => e.index)));
  };

  const clearSelection = () => {
    setSelected(new Set());
  };

  const handleConfirm = async (entries: PlaylistEntry[]) => {
    if (entries.length === 0) return;
    setSubmitting(true);
    try {
      await onConfirm(entries);
      onClose();
    } finally {
      setSubmitting(false);
    }
  };

  const currentEntry =
    playlist.currentEntryIndex !== null ? playlist.entries[playlist.currentEntryIndex] : null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-4">
      <div className="w-full max-w-2xl max-h-[85vh] flex flex-col rounded-2xl border border-slate-700/80 bg-slate-900 shadow-2xl">
        {/* Header */}
        <div className="flex items-start justify-between gap-4 p-5 border-b border-slate-800">
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-indigo-400 text-xs font-semibold uppercase tracking-wider mb-1">
              <ListMusic className="h-4 w-4" />
              {playlist.source === 'spotify'
                ? `偵測到 Spotify 播放清單 / 專輯（共 ${playlist.entries.length} 首）`
                : `偵測到合輯 / 播放清單（共 ${playlist.entries.length} 首）`}
            </div>
            <h2 className="text-lg font-bold text-white truncate">{playlist.title}</h2>
          </div>
          <button
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Toolbar */}
        <div className="p-4 border-b border-slate-800/80 flex flex-wrap items-center gap-2">
          <div className="relative flex-1 min-w-[200px]">
            <Search className="h-4 w-4 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="篩選合輯內的曲目名稱或作者..."
              className="w-full rounded-xl border border-slate-700 bg-slate-950/70 pl-9 pr-3 py-2 text-sm text-white placeholder-slate-500 focus:border-indigo-500 focus:outline-none"
            />
          </div>
          <button
            type="button"
            onClick={selectAllFiltered}
            className="px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs font-medium text-slate-200 cursor-pointer"
          >
            全選 ({filteredEntries.length})
          </button>
          <button
            type="button"
            onClick={clearSelection}
            className="px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-xs font-medium text-slate-300 cursor-pointer"
          >
            取消全選
          </button>
        </div>

        {/* Track list */}
        <div className="flex-1 overflow-y-auto divide-y divide-slate-800/60 p-2">
          {filteredEntries.map((entry) => {
            const isChecked = selected.has(entry.index);
            const isCurrent = playlist.currentEntryIndex === entry.index;
            return (
              <button
                key={`${entry.trackKey}-${entry.index}`}
                type="button"
                onClick={() => toggleIndex(entry.index)}
                className={`w-full flex items-center gap-3 p-2.5 rounded-xl text-left transition cursor-pointer ${
                  isChecked ? 'bg-indigo-500/15' : 'hover:bg-slate-800/60'
                }`}
              >
                {isChecked ? (
                  <CheckSquare className="h-5 w-5 text-indigo-400 shrink-0" />
                ) : (
                  <Square className="h-5 w-5 text-slate-600 shrink-0" />
                )}
                <span className="text-xs font-mono text-slate-500 w-7 text-right shrink-0">
                  #{entry.index + 1}
                </span>
                {entry.thumbnail ? (
                  <img
                    src={entry.thumbnail}
                    alt=""
                    className="h-9 w-12 rounded-md object-cover bg-slate-800 shrink-0"
                  />
                ) : (
                  <div className="h-9 w-12 rounded-md bg-slate-800 flex items-center justify-center shrink-0">
                    <Music className="h-4 w-4 text-slate-500" />
                  </div>
                )}
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-medium text-slate-100 truncate">
                      {entry.title}
                    </span>
                    {isCurrent && (
                      <span className="shrink-0 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-emerald-500/20 text-emerald-300 border border-emerald-500/30">
                        連結指向曲目
                      </span>
                    )}
                  </div>
                  <div className="text-xs text-slate-400 truncate">{entry.author}</div>
                </div>
                <span className="text-xs font-mono text-slate-400 shrink-0">
                  {formatDuration(entry.durationSec)}
                </span>
              </button>
            );
          })}
        </div>

        {/* Footer Actions */}
        <div className="p-4 border-t border-slate-800 flex flex-wrap items-center justify-between gap-2 bg-slate-900/95 rounded-b-2xl">
          <div className="flex items-center gap-2">
            {currentEntry && (
              <button
                type="button"
                disabled={submitting}
                onClick={() => handleConfirm([currentEntry])}
                className="px-3.5 py-2 rounded-xl bg-emerald-600/20 hover:bg-emerald-600/30 border border-emerald-500/30 text-emerald-300 text-xs font-semibold transition cursor-pointer"
              >
                🎵 只加入這首
              </button>
            )}
            <button
              type="button"
              disabled={submitting}
              onClick={() => handleConfirm(playlist.entries)}
              className="px-3.5 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold transition cursor-pointer"
            >
              📥 加入全部 ({playlist.entries.length})
            </button>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="px-3.5 py-2 rounded-xl text-slate-400 hover:text-white text-xs font-medium cursor-pointer"
            >
              取消
            </button>
            <button
              type="button"
              disabled={submitting || selected.size === 0}
              onClick={() => {
                const chosen = [...selected]
                  .sort((a, b) => a - b)
                  .map((i) => playlist.entries[i])
                  .filter(Boolean);
                void handleConfirm(chosen);
              }}
              className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white text-xs font-semibold transition cursor-pointer"
            >
              {submitting ? '加入中...' : `加入已選曲目 (${selected.size})`}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

import React, { useEffect, useState } from 'react';
import { AudioLines, KeyRound, ListMusic, Save, Send, SlidersHorizontal, Tv, Volume2, Clock, Radio } from 'lucide-react';
import { apiRequest } from '../api';
import type {
  ActionReplyMode,
  ActionSource,
  DefaultPlaylistMode,
  GuildSettings,
  GuildSummary,
  PlaybackSourceMode,
  TrackFadeMode,
} from '../types';

interface GuildSettingsPageProps {
  guild: GuildSummary;
  onNotify: (msg: string, type?: 'success' | 'error') => void;
}

export const GuildSettingsPage: React.FC<GuildSettingsPageProps> = ({ guild, onNotify }) => {
  const [settings, setSettings] = useState<GuildSettings | null>(null);
  const [saving, setSaving] = useState(false);
  const [deploying, setDeploying] = useState(false);

  const encodedGuildId = encodeURIComponent(guild.id);
  const isFluxer = guild.platform === 'fluxer';
  const platformName = isFluxer ? 'Fluxer' : 'Discord';

  useEffect(() => {
    void apiRequest<GuildSettings>(`/api/guilds/${encodedGuildId}/settings`)
      .then(setSettings)
      .catch((err) => onNotify((err as Error).message, 'error'));
  }, [guild.id]);

  if (!settings) {
    return <div className="p-8 text-center text-slate-400">載入伺服器設定中...</div>;
  }

  const update = <K extends keyof GuildSettings>(key: K, value: GuildSettings[K]) => {
    setSettings((prev) => (prev ? { ...prev, [key]: value } : prev));
  };

  const toggleLogSource = (src: ActionSource) => {
    const cur = new Set(settings.logSources);
    if (cur.has(src)) cur.delete(src);
    else cur.add(src);
    update('logSources', [...cur]);
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      const updated = await apiRequest<GuildSettings>(`/api/guilds/${encodedGuildId}/settings`, {
        method: 'PUT',
        body: JSON.stringify({
          controlChannelId: settings.controlChannelId,
          controlChannelDirectRequest: settings.controlChannelDirectRequest,
          controlPanelRemoveReactions: settings.controlPanelRemoveReactions,
          actionReplyMode: settings.actionReplyMode,
          actionReplyDeleteSec: settings.actionReplyDeleteSec,
          ephemeralAutoDeleteEnabled: settings.ephemeralAutoDeleteEnabled,
          ephemeralDeleteSec: settings.ephemeralDeleteSec,
          logChannelId: settings.logChannelId,
          logEnabled: settings.logEnabled,
          logSources: settings.logSources,
          emptyChannelTimeoutSec: settings.emptyChannelTimeoutSec,
          autoResumeOnRejoin: settings.autoResumeOnRejoin,
          voiceStatusEnabled: settings.voiceStatusEnabled,
          voiceStatusTemplate: settings.voiceStatusTemplate,
          defaultVolume: settings.defaultVolume,
          normalizeVolume: settings.normalizeVolume,
          normalizeTargetLufs: settings.normalizeTargetLufs,
          maxQueueSize: settings.maxQueueSize,
          djRoleId: settings.djRoleId,
          webAccessRoleId: settings.webAccessRoleId,
          webAccessTtlMin: settings.webAccessTtlMin,
          requireSameVoiceChannel: settings.requireSameVoiceChannel,
          defaultPlaylistEnabled: settings.defaultPlaylistEnabled,
          defaultPlaylistMode: settings.defaultPlaylistMode,
          defaultPlaylistInterruptOnRequest: settings.defaultPlaylistInterruptOnRequest,
          pauseFadeEnabled: settings.pauseFadeEnabled,
          pauseFadeSec: settings.pauseFadeSec,
          trackFadeEnabled: settings.trackFadeEnabled,
          trackFadeMode: settings.trackFadeMode,
          trackFadeSec: settings.trackFadeSec,
          playbackSourceMode: settings.playbackSourceMode,
        }),
      });
      setSettings(updated);
      onNotify('伺服器設定已儲存並立即套用！', 'success');
    } catch (err) {
      onNotify((err as Error).message, 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleDeployPanel = async () => {
    if (!settings.controlChannelId) {
      onNotify('請先選擇一個播放狀態控制頻道', 'error');
      return;
    }
    setDeploying(true);
    try {
      const res = await apiRequest<{ settings: GuildSettings }>(
        `/api/guilds/${encodedGuildId}/control-panel/deploy`,
        {
          method: 'POST',
          body: JSON.stringify({ channelId: settings.controlChannelId }),
        },
      );
      setSettings(res.settings);
      onNotify('已於指定頻道部署最新播放狀態控制面板！', 'success');
    } catch (err) {
      onNotify((err as Error).message, 'error');
    } finally {
      setDeploying(false);
    }
  };

  return (
    <div className="space-y-6 max-w-4xl">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-xl font-bold text-white">伺服器設定 — {guild.name}</h2>
          <p className="text-sm text-slate-400">設定控制頻道、操作紀錄回復、標準化音量、無人退房與語音狀態 RPC</p>
        </div>
        <button
          type="button"
          disabled={saving}
          onClick={() => void handleSave()}
          className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-sm font-semibold text-white cursor-pointer"
        >
          <Save className="h-4 w-4" />
          {saving ? '儲存中...' : '儲存變更'}
        </button>
      </div>

      {/* Playback Source Mode */}
      <section className="rounded-2xl border border-slate-800 bg-slate-900/70 p-5 space-y-4">
        <div className="flex items-center gap-2 text-emerald-400 font-semibold">
          <Radio className="h-5 w-5" />
          播放音源模式 (YouTube / Spotify / 雙模式)
        </div>
        <p className="text-xs text-slate-400">
          預設為 YouTube 模式；切換為 Spotify 模式或雙模式後，系統會在背景下載 Spotify 原始音檔並由內部播放器統一播放（不搶占帳號目前播放狀態，且完整支援 Crossfade 與標準化音量）。
        </p>
        <div className="grid md:grid-cols-3 gap-3">
          {(
            [
              {
                value: 'youtube' as PlaybackSourceMode,
                title: 'YouTube 模式（預設）',
                desc: '使用 yt-dlp 播放 YouTube / SoundCloud 等來源與獨立 YouTube 緩存。',
              },
              {
                value: 'spotify' as PlaybackSourceMode,
                title: 'Spotify 模式（原生下載）',
                desc: '背景下載 Spotify 原始音訊至獨立快取並由內部播放器播放，支援 Spotify 曲庫搜尋。',
              },
              {
                value: 'dual' as PlaybackSourceMode,
                title: '雙模式（YouTube + Spotify）',
                desc: '同時支援 YouTube 與 Spotify 混排、雙來源搜尋、跨來源 Crossfade 與各自獨立快取。',
              },
            ]
          ).map((opt) => {
            const active = settings.playbackSourceMode === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                onClick={() => update('playbackSourceMode', opt.value)}
                className={`text-left rounded-xl border p-3.5 transition cursor-pointer ${
                  active
                    ? 'border-emerald-500/70 bg-emerald-500/10 text-white'
                    : 'border-slate-800 bg-slate-950/60 text-slate-300 hover:border-slate-700'
                }`}
              >
                <div className="text-sm font-semibold">{opt.title}</div>
                <div className="text-xs text-slate-400 mt-1">{opt.desc}</div>
              </button>
            );
          })}
        </div>
      </section>

      {/* Control Channel */}
      <section className="rounded-2xl border border-slate-800 bg-slate-900/70 p-5 space-y-4">
        <div className="flex items-center gap-2 text-indigo-400 font-semibold">
          <Tv className="h-5 w-5" />
          播放狀態控制頻道
        </div>
        {isFluxer && (
          <p className="text-xs text-cyan-300/90 bg-cyan-500/10 border border-cyan-500/25 rounded-xl px-3.5 py-2">
            Fluxer 控制頻道採用常駐 Embed 面板搭配表情符號反應按鈕（⏯️⏮️⏭️⏹️🔁🔀🔉🔊👋）與頻道直接貼連結點歌。
          </p>
        )}

        <div className="grid md:grid-cols-2 gap-4">
          <div className="md:col-span-2">
            <label className="block text-xs text-slate-400 mb-1.5">控制面板文字頻道</label>
            <div className="flex gap-2">
              <select
                value={settings.controlChannelId ?? ''}
                onChange={(e) => update('controlChannelId', e.target.value || null)}
                className="flex-1 rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
              >
                <option value="">（未設定）</option>
                {guild.textChannels.map((ch) => (
                  <option key={ch.id} value={ch.id}>
                    # {ch.name}
                  </option>
                ))}
              </select>
              <button
                type="button"
                disabled={deploying || !settings.controlChannelId}
                onClick={() => void handleDeployPanel()}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-xs font-semibold text-white cursor-pointer"
              >
                <Send className="h-3.5 w-3.5" />
                {deploying ? '部署中...' : '部署/刷新面板'}
              </button>
            </div>
          </div>

          <label className="flex items-center justify-between rounded-xl border border-slate-800 bg-slate-950/50 px-4 py-3 cursor-pointer">
            <div>
              <div className="text-sm font-medium text-white">控制頻道直接貼入連結點歌</div>
              <div className="text-xs text-slate-400">在該頻道底部輸入欄直接貼連結或歌名即自動加入，並於提示移除時同步清理原訊息</div>
            </div>
            <input
              type="checkbox"
              checked={settings.controlChannelDirectRequest}
              onChange={(e) => update('controlChannelDirectRequest', e.target.checked)}
              className="h-5 w-5 accent-indigo-500 cursor-pointer"
            />
          </label>

          <label className="flex items-center justify-between rounded-xl border border-slate-800 bg-slate-950/50 px-4 py-3 cursor-pointer">
            <div>
              <div className="text-sm font-medium text-white">自動移除播放控制面板反應</div>
              <div className="text-xs text-slate-400">自動移除使用者對控制面板訊息按的表情符號反應，保持面板整潔</div>
            </div>
            <input
              type="checkbox"
              checked={settings.controlPanelRemoveReactions}
              onChange={(e) => update('controlPanelRemoveReactions', e.target.checked)}
              className="h-5 w-5 accent-indigo-500 cursor-pointer"
            />
          </label>
        </div>
      </section>

      {/* Action Replies & Log Channel */}
      <section className="rounded-2xl border border-slate-800 bg-slate-900/70 p-5 space-y-4">
        <div className="flex items-center gap-2 text-indigo-400 font-semibold">
          <SlidersHorizontal className="h-5 w-5" />
          操作紀錄與回復設定
        </div>

        <div className="grid md:grid-cols-2 gap-4">
          <div>
            <label className="block text-xs text-slate-400 mb-1.5">{platformName} 操作回覆模式</label>
            <select
              value={settings.actionReplyMode}
              onChange={(e) => update('actionReplyMode', e.target.value as ActionReplyMode)}
              className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
            >
              <option value="ephemeral">
                {isFluxer ? '自動刪除回覆（Fluxer 無 Ephemeral，自動回退 N 秒刪除）' : '僅操作者可見 (Ephemeral)'}
              </option>
              <option value="channel">公開回覆於觸發頻道</option>
              <option value="channel_autodelete">公開回覆並於 N 秒後自動刪除</option>
              <option value="silent">靜默（僅更新面板與紀錄）</option>
            </select>
          </div>

          <div>
            <label className="block text-xs text-slate-400 mb-1.5">公開回覆自動刪除秒數</label>
            <input
              type="number"
              min={2}
              max={300}
              value={settings.actionReplyDeleteSec}
              onChange={(e) => update('actionReplyDeleteSec', Number(e.target.value))}
              className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
            />
          </div>

          <label className="flex items-center justify-between rounded-xl border border-slate-800 bg-slate-950/50 px-4 py-3 cursor-pointer">
            <span>
              <span className="block text-sm font-medium text-white">私人通知自動刪除</span>
              <span className="text-xs text-slate-400">限僅操作者可見的操作結果與提示。選單會保留到操作完成。</span>
            </span>
            <input
              type="checkbox"
              checked={settings.ephemeralAutoDeleteEnabled}
              onChange={(e) => update('ephemeralAutoDeleteEnabled', e.target.checked)}
              className="h-5 w-5 accent-indigo-500"
            />
          </label>

          <div>
            <label htmlFor="ephemeral-delete-sec" className="block text-xs text-slate-400 mb-1.5">私人通知自動刪除秒數（2～300）</label>
            <input
              id="ephemeral-delete-sec"
              type="number"
              min={2}
              max={300}
              disabled={!settings.ephemeralAutoDeleteEnabled}
              value={settings.ephemeralDeleteSec || ''}
              onChange={(e) => update('ephemeralDeleteSec', Number(e.target.value))}
              onBlur={() => update('ephemeralDeleteSec', Math.max(2, Math.min(300, Math.round(settings.ephemeralDeleteSec))))}
              className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white disabled:opacity-50"
            />
          </div>

          <div>
            <label className="block text-xs text-slate-400 mb-1.5">操作紀錄同步頻道</label>
            <select
              value={settings.logChannelId ?? ''}
              onChange={(e) => update('logChannelId', e.target.value || null)}
              className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
            >
              <option value="">（不傳送至文字頻道）</option>
              {guild.textChannels.map((ch) => (
                <option key={ch.id} value={ch.id}>
                  # {ch.name}
                </option>
              ))}
            </select>
          </div>

          <div className="flex items-center justify-between rounded-xl border border-slate-800 bg-slate-950/50 px-4 py-3">
            <div>
              <div className="text-sm font-medium text-white">啟用 {platformName} 操作紀錄頻道</div>
              <div className="text-xs text-slate-400">將點歌、跳過、移除、網頁操作等紀錄發送到紀錄頻道</div>
            </div>
            <input
              type="checkbox"
              checked={settings.logEnabled}
              onChange={(e) => update('logEnabled', e.target.checked)}
              className="h-5 w-5 accent-indigo-500 cursor-pointer"
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-4 pt-1">
          <span className="text-xs text-slate-400">記錄來源：</span>
          {(['discord', 'fluxer', 'web', 'system'] as ActionSource[]).map((src) => (
            <label key={src} className="inline-flex items-center gap-2 text-sm text-slate-200 cursor-pointer">
              <input
                type="checkbox"
                checked={settings.logSources.includes(src)}
                onChange={() => toggleLogSource(src)}
                className="accent-indigo-500"
              />
              {src === 'discord'
                ? 'Discord 互動'
                : src === 'fluxer'
                  ? 'Fluxer 互動'
                  : src === 'web'
                    ? '網頁後台'
                    : '系統事件'}
            </label>
          ))}
        </div>
      </section>

      {/* Audio & Volume Normalization (EBU R128) */}
      <section className="rounded-2xl border border-slate-800 bg-slate-900/70 p-5 space-y-4">
        <div className="flex items-center gap-2 text-emerald-400 font-semibold">
          <Volume2 className="h-5 w-5" />
          音訊與標準化音量設定 (EBU R128)
        </div>

        <div className="flex items-center justify-between rounded-xl border border-emerald-500/25 bg-emerald-500/5 px-4 py-3">
          <div>
            <div className="text-sm font-semibold text-white">啟用標準化音量 (Loudness Normalization)</div>
            <div className="text-xs text-slate-400">
              自動平衡不同影片來源的音量落差；搭配預先緩存量測進行高品質二階段線性響度校正
            </div>
          </div>
          <input
            type="checkbox"
            checked={settings.normalizeVolume}
            onChange={(e) => update('normalizeVolume', e.target.checked)}
            className="h-5 w-5 accent-emerald-500 cursor-pointer"
          />
        </div>

        <div className="grid md:grid-cols-2 gap-4">
          <div className="rounded-xl border border-slate-800 bg-slate-950/50 p-4">
            <div className="flex items-center justify-between mb-2">
              <label className="text-xs text-slate-300 font-medium">目標響度 (LUFS)</label>
              <span className="text-sm font-mono font-bold text-emerald-300">
                {settings.normalizeTargetLufs} LUFS
              </span>
            </div>
            <input
              type="range"
              min={-24}
              max={-5}
              step={0.5}
              disabled={!settings.normalizeVolume}
              value={settings.normalizeTargetLufs}
              onChange={(e) => update('normalizeTargetLufs', Number(e.target.value))}
              className="w-full accent-emerald-500 disabled:opacity-40 cursor-pointer"
            />
            <div className="flex gap-2 mt-3">
              {[
                { label: '柔和 (-16)', val: -16 },
                { label: '標準 (-14)', val: -14 },
                { label: '響亮 (-11)', val: -11 },
              ].map((preset) => (
                <button
                  key={preset.val}
                  type="button"
                  disabled={!settings.normalizeVolume}
                  onClick={() => update('normalizeTargetLufs', preset.val)}
                  className={`flex-1 py-1.5 rounded-lg text-xs font-medium border transition cursor-pointer disabled:opacity-40 ${
                    settings.normalizeTargetLufs === preset.val
                      ? 'bg-emerald-500/20 border-emerald-500/40 text-emerald-300'
                      : 'bg-slate-800 border-slate-700 text-slate-300 hover:bg-slate-700'
                  }`}
                >
                  {preset.label}
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-3">
            <div>
              <label className="block text-xs text-slate-400 mb-1">預設音量 ({settings.defaultVolume}%)</label>
              <input
                type="range"
                min={0}
                max={150}
                value={settings.defaultVolume}
                onChange={(e) => update('defaultVolume', Number(e.target.value))}
                className="w-full accent-indigo-500 cursor-pointer"
              />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs text-slate-400 mb-1">佇列上限（首）</label>
                <input
                  type="number"
                  min={10}
                  max={2000}
                  value={settings.maxQueueSize}
                  onChange={(e) => update('maxQueueSize', Number(e.target.value))}
                  className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
                />
              </div>
              <div>
                <label className="block text-xs text-slate-400 mb-1">DJ 身分組限制</label>
                <select
                  value={settings.djRoleId ?? ''}
                  onChange={(e) => update('djRoleId', e.target.value || null)}
                  className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
                >
                  <option value="">（無限制）</option>
                  {guild.roles.map((r) => (
                    <option key={r.id} value={r.id}>
                      @{r.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <label className="flex items-center justify-between rounded-xl border border-slate-800 bg-slate-950/50 px-4 py-3 cursor-pointer">
              <div className="pr-3">
                <div className="text-sm font-medium text-white">限制同語音頻道才能操作播放</div>
                <div className="text-xs text-slate-400">
                  開啟後，當機器人已在語音頻道中時，Discord 成員必須在相同語音頻道才能點歌、控制播放或修改佇列
                </div>
              </div>
              <input
                type="checkbox"
                checked={settings.requireSameVoiceChannel}
                onChange={(e) => update('requireSameVoiceChannel', e.target.checked)}
                className="h-5 w-5 accent-indigo-500 cursor-pointer"
              />
            </label>
          </div>
        </div>
      </section>

      {/* Fade & Track Transition Settings */}
      <section className="rounded-2xl border border-slate-800 bg-slate-900/70 p-5 space-y-4">
        <div className="flex items-center gap-2 text-cyan-400 font-semibold">
          <AudioLines className="h-5 w-5" />
          淡出淡入與接歌過渡設定
        </div>

        <div className="grid md:grid-cols-2 gap-4">
          {/* Pause / Resume Fade */}
          <div className="rounded-xl border border-slate-800 bg-slate-950/50 p-4 space-y-3">
            <label className="flex items-center justify-between cursor-pointer">
              <div className="pr-3">
                <div className="text-sm font-semibold text-white">暫停／繼續淡出淡入</div>
                <div className="text-xs text-slate-400">
                  暫停與恢復播放（含無人回房續播）時平滑調整音量，避免突兀斷音
                </div>
              </div>
              <input
                type="checkbox"
                checked={settings.pauseFadeEnabled}
                onChange={(e) => update('pauseFadeEnabled', e.target.checked)}
                className="h-5 w-5 accent-cyan-500 cursor-pointer"
              />
            </label>

            <div className="pt-1">
              <div className="flex items-center justify-between mb-1.5">
                <label className="text-xs text-slate-300 font-medium">暫停／繼續淡出淡入秒數</label>
                <span className="text-sm font-mono font-bold text-cyan-300">
                  {settings.pauseFadeSec.toFixed(1)} 秒
                </span>
              </div>
              <input
                type="range"
                min={0.1}
                max={5}
                step={0.1}
                disabled={!settings.pauseFadeEnabled}
                value={settings.pauseFadeSec}
                onChange={(e) => update('pauseFadeSec', Number(e.target.value))}
                className="w-full accent-cyan-500 disabled:opacity-40 cursor-pointer"
              />
              <div className="flex gap-2 mt-2.5">
                {[0.5, 0.8, 1.5].map((sec) => (
                  <button
                    key={sec}
                    type="button"
                    disabled={!settings.pauseFadeEnabled}
                    onClick={() => update('pauseFadeSec', sec)}
                    className={`flex-1 py-1.5 rounded-lg text-xs font-medium border transition cursor-pointer disabled:opacity-40 ${
                      settings.pauseFadeSec === sec
                        ? 'bg-cyan-500/20 border-cyan-500/40 text-cyan-300'
                        : 'bg-slate-800 border-slate-700 text-slate-300 hover:bg-slate-700'
                    }`}
                  >
                    {sec}s
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* Track-to-Track Transition Fade */}
          <div className="rounded-xl border border-slate-800 bg-slate-950/50 p-4 space-y-3">
            <label className="flex items-center justify-between cursor-pointer">
              <div className="pr-3">
                <div className="text-sm font-semibold text-white">接下一首歌淡出淡入</div>
                <div className="text-xs text-slate-400">
                  自然播完與手動切歌時平滑過渡（手動切歌淡出淡入上限 1.5 秒以維持反應速度）
                </div>
              </div>
              <input
                type="checkbox"
                checked={settings.trackFadeEnabled}
                onChange={(e) => update('trackFadeEnabled', e.target.checked)}
                className="h-5 w-5 accent-cyan-500 cursor-pointer"
              />
            </label>

            <div>
              <label className="block text-xs text-slate-400 mb-1.5">接歌過渡模式</label>
              <select
                disabled={!settings.trackFadeEnabled}
                value={settings.trackFadeMode}
                onChange={(e) => update('trackFadeMode', e.target.value as TrackFadeMode)}
                className="w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-sm text-white disabled:opacity-40"
              >
                <option value="sequential">依序淡出再淡入（上一首淡出至靜音後，下一首淡入）</option>
                <option value="crossfade">重疊交錯混音 Crossfade（上一首淡出同時下一首同步淡入）</option>
              </select>
            </div>

            <div>
              <div className="flex items-center justify-between mb-1.5">
                <label className="text-xs text-slate-300 font-medium">接歌淡出淡入秒數</label>
                <span className="text-sm font-mono font-bold text-cyan-300">
                  {settings.trackFadeSec.toFixed(1)} 秒
                </span>
              </div>
              <input
                type="range"
                min={0.5}
                max={15}
                step={0.5}
                disabled={!settings.trackFadeEnabled}
                value={settings.trackFadeSec}
                onChange={(e) => update('trackFadeSec', Number(e.target.value))}
                className="w-full accent-cyan-500 disabled:opacity-40 cursor-pointer"
              />
              <div className="flex gap-2 mt-2.5">
                {[2, 3, 5].map((sec) => (
                  <button
                    key={sec}
                    type="button"
                    disabled={!settings.trackFadeEnabled}
                    onClick={() => update('trackFadeSec', sec)}
                    className={`flex-1 py-1.5 rounded-lg text-xs font-medium border transition cursor-pointer disabled:opacity-40 ${
                      settings.trackFadeSec === sec
                        ? 'bg-cyan-500/20 border-cyan-500/40 text-cyan-300'
                        : 'bg-slate-800 border-slate-700 text-slate-300 hover:bg-slate-700'
                    }`}
                  >
                    {sec}s
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* Empty Channel & Voice Status RPC */}
      <div className="grid md:grid-cols-2 gap-6">
        <section className="rounded-2xl border border-slate-800 bg-slate-900/70 p-5 space-y-4">
          <div className="flex items-center gap-2 text-amber-400 font-semibold">
            <Clock className="h-5 w-5" />
            頻道無人行為設定
          </div>
          <div>
            <label className="block text-xs text-slate-400 mb-1.5">
              無人時倒數退出秒數（0 = 僅暫停，永不自動退出）
            </label>
            <input
              type="number"
              min={0}
              max={86400}
              value={settings.emptyChannelTimeoutSec}
              onChange={(e) => update('emptyChannelTimeoutSec', Number(e.target.value))}
              className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
            />
          </div>
          <label className="flex items-center justify-between rounded-xl border border-slate-800 bg-slate-950/50 px-4 py-3 cursor-pointer">
            <div>
              <div className="text-sm font-medium text-white">有人回房自動繼續播放</div>
              <div className="text-xs text-slate-400">倒數期間有成員重新加入時自動恢復播放</div>
            </div>
            <input
              type="checkbox"
              checked={settings.autoResumeOnRejoin}
              onChange={(e) => update('autoResumeOnRejoin', e.target.checked)}
              className="h-5 w-5 accent-amber-500"
            />
          </label>
        </section>

        <section className="rounded-2xl border border-slate-800 bg-slate-900/70 p-5 space-y-4">
          <div className="flex items-center gap-2 text-sky-400 font-semibold">
            <Radio className="h-5 w-5" />
            語音頻道狀態列 (RPC)
          </div>
          {isFluxer && (
            <p className="text-xs text-amber-300/90 bg-amber-500/10 border border-amber-500/25 rounded-xl px-3 py-2">
              Fluxer 平台目前不支援語音頻道狀態列，此設定僅適用於 Discord 伺服器。
            </p>
          )}
          <label className="flex items-center justify-between rounded-xl border border-slate-800 bg-slate-950/50 px-4 py-3 cursor-pointer">
            <div>
              <div className="text-sm font-medium text-white">在語音頻道下方顯示播放中曲目</div>
              <div className="text-xs text-slate-400">需賦予機器人「設定語音頻道狀態」權限</div>
            </div>
            <input
              type="checkbox"
              checked={settings.voiceStatusEnabled}
              onChange={(e) => update('voiceStatusEnabled', e.target.checked)}
              className="h-5 w-5 accent-sky-500"
            />
          </label>
          <div>
            <label className="block text-xs text-slate-400 mb-1.5">
              顯示格式（可用 {'{title}'}、{'{author}'}）
            </label>
            <input
              type="text"
              value={settings.voiceStatusTemplate}
              onChange={(e) => update('voiceStatusTemplate', e.target.value)}
              className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
            />
          </div>
        </section>
      </div>

      {/* Web Access Temporary Link Settings */}
      <section className="rounded-2xl border border-slate-800 bg-slate-900/70 p-5 space-y-4">
        <div className="flex items-center gap-2 text-indigo-400 font-semibold">
          <KeyRound className="h-5 w-5" />
          {platformName} 限時網頁存取設定
        </div>
        <p className="text-xs text-slate-400">
          {isFluxer
            ? '擁有指定身分組（或管理伺服器權限）的成員，可在 Fluxer 輸入 `!web` 指令，由機器人透過私訊傳送僅限本伺服器的免密限時登入連結。請同時確認已於「全域 / RPC / 緩存」或環境變數設定 `WEB_PUBLIC_URL`。'
            : '擁有指定身分組（或管理伺服器權限）的成員，可在 Discord 播放控制面板點擊「⚙️ 設定」產生僅限本伺服器的免密限時登入連結。請同時確認已於「全域 / RPC / 緩存」或環境變數設定 `WEB_PUBLIC_URL`。'}
        </p>

        <div className="grid md:grid-cols-2 gap-4">
          <div>
            <label className="block text-xs text-slate-400 mb-1.5">允許產生限時網頁連結的身分組</label>
            <select
              value={settings.webAccessRoleId ?? ''}
              onChange={(e) => update('webAccessRoleId', e.target.value || null)}
              className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
            >
              <option value="">（僅限伺服器管理員）</option>
              {guild.roles.map((r) => (
                <option key={r.id} value={r.id}>
                  @{r.name}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-xs text-slate-400 mb-1.5">限時連結與登入有效分鐘數（5～1440）</label>
            <div className="flex gap-2">
              <input
                type="number"
                min={5}
                max={1440}
                value={settings.webAccessTtlMin || ''}
                onChange={(e) => update('webAccessTtlMin', Number(e.target.value))}
                onBlur={() =>
                  update(
                    'webAccessTtlMin',
                    Math.max(5, Math.min(1440, Math.round(settings.webAccessTtlMin || 30))),
                  )
                }
                className="w-28 rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white"
              />
              <div className="flex flex-1 gap-1.5">
                {[15, 30, 60, 180].map((min) => (
                  <button
                    key={min}
                    type="button"
                    onClick={() => update('webAccessTtlMin', min)}
                    className={`flex-1 py-1.5 rounded-lg text-xs font-medium border transition cursor-pointer ${
                      settings.webAccessTtlMin === min
                        ? 'bg-indigo-500/20 border-indigo-500/40 text-indigo-300'
                        : 'bg-slate-800 border-slate-700 text-slate-300 hover:bg-slate-700'
                    }`}
                  >
                    {min >= 60 ? `${min / 60}小時` : `${min}分`}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* Default Playlist Settings */}
      <section className="rounded-2xl border border-slate-800 bg-slate-900/70 p-5 space-y-4">
        <div className="flex items-center gap-2 text-violet-400 font-semibold">
          <ListMusic className="h-5 w-5" />
          預設播放清單自動播放設定
        </div>
        <div className="grid md:grid-cols-3 gap-4">
          <label className="flex items-center justify-between rounded-xl border border-slate-800 bg-slate-950/50 px-4 py-3 cursor-pointer">
            <div className="pr-2">
              <div className="text-sm font-medium text-white">無歌曲時自動播放</div>
              <div className="text-xs text-slate-400">待播佇列為空時自動接播預設清單</div>
            </div>
            <input
              type="checkbox"
              checked={settings.defaultPlaylistEnabled}
              onChange={(e) => update('defaultPlaylistEnabled', e.target.checked)}
              className="h-5 w-5 accent-violet-500 cursor-pointer"
            />
          </label>

          <div className="rounded-xl border border-slate-800 bg-slate-950/50 px-4 py-3">
            <label className="block text-xs text-slate-400 mb-1.5">播放順序</label>
            <select
              value={settings.defaultPlaylistMode}
              onChange={(e) => update('defaultPlaylistMode', e.target.value as DefaultPlaylistMode)}
              className="w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-sm text-white"
            >
              <option value="shuffle">隨機播放（不重複一輪）</option>
              <option value="sequential">依序循環播放</option>
            </select>
          </div>

          <label className="flex items-center justify-between rounded-xl border border-slate-800 bg-slate-950/50 px-4 py-3 cursor-pointer">
            <div className="pr-2">
              <div className="text-sm font-medium text-white">新點歌立即插播</div>
              <div className="text-xs text-slate-400">有人點歌時立即中斷預設清單曲目</div>
            </div>
            <input
              type="checkbox"
              checked={settings.defaultPlaylistInterruptOnRequest}
              onChange={(e) => update('defaultPlaylistInterruptOnRequest', e.target.checked)}
              className="h-5 w-5 accent-violet-500 cursor-pointer"
            />
          </label>
        </div>
      </section>
    </div>
  );
};

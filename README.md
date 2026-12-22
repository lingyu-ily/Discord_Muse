# Discord Muse 🎵

功能完整的 Discord 音樂機器人，整合現代化網頁即時控制台、完整 Discord Slash 指令與常駐控制頻道、持久化 LRU 預先緩存、EBU R128 標準化音量、合輯選單與 Calagopus Egg 部署支援。

## 核心功能

- **Discord 完整指令與 UI 控制**：支援 `/play`、`/search`、`/spotify`、`/pause`、`/resume`、`/skip`、`/previous`、`/stop`、`/seek`、`/volume`、`/loop`、`/shuffle`、`/nowplaying`、`/queue`、`/remove`、`/move`、`/clear`、`/join`、`/leave`、`/cache`、`/setup-channel`、`/settings`。
- **三段式播放音源模式 & 統一內部播放器（無搶占 Spotify 原生下載）**：預設為 **YouTube 模式**，各伺服器可於 `/settings playback`、快速設定面板或網頁後台切換為 **Spotify 模式** 或 **雙模式（YouTube + Spotify 混排）**。透過內建 `@sonn-audio/node-librespot` 搭配 Spotify Premium 帳號直接下載最高 320 kbps Spotify 原始音檔（不經過 YouTube 配對、**不啟動 Spotify Connect 裝置、完全不搶占帳號目前播放狀態**），下載完成後統一交由內部 `FFmpeg → PcmMixerStream` 管線播放，完整支援多伺服器同時播放、背景預先緩存、EBU R128 2-pass 標準化音量、Crossfade 與精準 Seek。
- **YouTube 與 Spotify 獨立雙桶快取管理**：YouTube 預先緩存存放於 `data/cache/`，Spotify 下載快取獨立存放於 `data/spotify-cache/`，具備各自的開關、容量上限、LRU 淘汰、佇列保護與清理入口（`/cache` 與網頁「全域設定」）。
- **常駐播放狀態控制頻道**：透過 `/setup-channel` 或網頁一鍵部署即時更新的播放器面板，並預設開啟「直接於頻道底部輸入欄貼入連結即自動點歌」並自動清理原訊息，維持面板常駐整潔。
- **多組預設歌單**：在網頁「預設播放清單」新增、改名或刪除歌單，每份最多 500 首。選擇要編輯的歌單不會改變播放來源。按「設為使用中」，或在 Discord「管理佇列」的預設歌單選單切換，會替整個伺服器記住選擇。切換沿用 DJ 與同語音頻道限制，保留目前歌曲和點歌佇列。原有曲目在升級後會自動歸入「預設歌單」。
- **預設歌單指令**：`/default-playlist view`、`add`、`remove`、`clear`、`play` 作用於使用中的歌單。`config` 的自動播放、播放順序與點歌插播設定由所有歌單共用。
- **僅觸發使用者可見的佇列移除選單**：點擊「🗂️ 管理佇列」按鈕會回傳 `Ephemeral` 多選選單（含分頁），僅觸發者可見，可直接勾選一或多首曲目移出佇列。
- **相容 `&list=` 合輯 / 播放清單選單**：貼入含 `&list=` 或播放清單網址時自動解析清單並彈出互動選單，讓使用者自由選擇「只加入這首」、「加入全部」或勾選特定曲目（Discord 與網頁皆支援）。
- **持久化音樂預先緩存 (LRU)**：曲目加入佇列即於背景預先下載至 `data/cache/`，重啟後自動複用秒播；可設定容量上限並透過 LRU 自動淘汰未在佇列中的舊檔。
- **EBU R128 標準化音量**：緩存下載完成後自動於背景量測音訊響度，各伺服器可獨立開關標準化音量與目標響度（預設 `-14 LUFS`，支援 `-24` ~ `-5 LUFS`），消除不同來源音量落差。
- **頻道無人暫停與倒數退出**：語音頻道內真人成員歸零時立即暫停播放，且**僅於無人狀態**才開始計算退出語音頻道的時間；若倒數期間有人重新加入，立即取消計時並可設定自動續播。
- **RPC 播放狀態顯示**：可分別開關 Bot 自身的 Discord 活動狀態（Listening / Playing / Watching / Custom）與語音頻道狀態列（Voice Channel Status）。
- **網頁完整控制與設定後台**：單埠整合 React + Socket.IO，提供管理員密碼 / API Token 驗證、置頂常駐連結輸入欄、語音頻道切換、即時佇列與緩存管理、完整伺服器與全域設定及即時操作紀錄。
- **支援 Discord DAVE E2EE 語音加密**：內建 `@discordjs/voice` + `@snazzah/davey`。

---

## 本機快速啟動

### 環境需求
- Node.js **22.13+** 或 **24+**（使用內建 `node:sqlite`）
- FFmpeg（系統已安裝或自動回退 `ffmpeg-static`）
- `yt-dlp`（若系統未安裝，首次點歌會自動下載至 `data/bin/`）
- **Spotify 原生音訊下載引擎**：由 npm 依賴 `@sonn-audio/node-librespot` 內建跨平台預編譯 N-API 模組（支援 Windows / Linux x64 & arm64 / macOS），無需額外安裝外部執行檔；需 Spotify Premium 帳號於網頁「全域設定」完成一次 OAuth 授權。

### 安裝與啟動
```bash
cp .env.example .env
# 編輯 .env 填入 DISCORD_TOKEN、DISCORD_CLIENT_ID 與 WEB_ADMIN_PASSWORD

npm install
npm --prefix web install
npm run build
npm start
```

啟動後開啟 `http://localhost:3000` 即可進入網頁控制台。

### Discord Bot 權限與 Intents 設定
請至 [Discord Developer Portal](https://discord.com/developers/applications)：
1. 開啟 **Bot -> Privileged Gateway Intents** 中的 **Message Content Intent**（用於控制頻道直接貼入連結點歌）。
2. 邀請機器人時勾選權限：`View Channels`、`Send Messages`、`Manage Messages`、`Embed Links`、`Connect`、`Speak`、`Set Voice Channel Status`。

---

## Calagopus / Pterodactyl Egg 部署

本專案已於 [calagopus/egg-discord-muse.json](calagopus/egg-discord-muse.json) 提供標準 `PTDL_v2` 格式 Egg：
1. 進入 Calagopus 後台 **Admin → Nests → Eggs → Import**，上傳 `calagopus/egg-discord-muse.json`。
2. 建立伺服器並選擇 `Discord Muse Music Bot` Egg（推薦 Docker 映像檔：`Node.js 24 (Recommended)`）。
3. 於變數頁面填入 `DISCORD_TOKEN`、`DISCORD_CLIENT_ID`、`WEB_ADMIN_PASSWORD`（以及你的 `GIT_REPO` 或手動上傳專案檔案）。
4. 啟動伺服器，當主控台印出 `Discord Muse is ready` 即代表上線完成，網頁後台會直接綁定於面板指派的 `SERVER_PORT`。

---

## 自動化測試
```bash
npm test
```

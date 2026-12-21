import {
  ChannelType,
  PermissionFlagsBits,
  SlashCommandBuilder,
  type RESTPostAPIChatInputApplicationCommandsJSONBody,
} from 'discord.js';

export function buildSlashCommands(): RESTPostAPIChatInputApplicationCommandsJSONBody[] {
  const commands = [
    new SlashCommandBuilder()
      .setName('play')
      .setDescription('播放音樂網址或搜尋關鍵字（依模式支援 YouTube / Spotify 與合輯選單）')
      .addStringOption((opt) =>
        opt
          .setName('query')
          .setDescription('YouTube / Spotify 連結、合輯網址，或搜尋關鍵字')
          .setRequired(true),
      )
      .addBooleanOption((opt) =>
        opt
          .setName('next')
          .setDescription('是否插播至佇列最前方')
          .setRequired(false),
      ),

    new SlashCommandBuilder()
      .setName('search')
      .setDescription('搜尋前 10 筆音樂結果並由選單挑選播放')
      .addStringOption((opt) =>
        opt.setName('query').setDescription('欲搜尋的歌曲名稱或關鍵字').setRequired(true),
      )
      .addStringOption((opt) =>
        opt
          .setName('source')
          .setDescription('搜尋來源（預設依伺服器音源模式自動決定）')
          .addChoices(
            { name: '依伺服器模式自動', value: 'auto' },
            { name: 'YouTube', value: 'youtube' },
            { name: 'Spotify', value: 'spotify' },
          ),
      ),

    new SlashCommandBuilder().setName('pause').setDescription('暫停目前播放'),
    new SlashCommandBuilder().setName('resume').setDescription('繼續播放音樂'),

    new SlashCommandBuilder()
      .setName('skip')
      .setDescription('跳過目前歌曲（可指定跳過首數）')
      .addIntegerOption((opt) =>
        opt.setName('count').setDescription('要跳過的歌曲數量（預設 1）').setMinValue(1).setMaxValue(50),
      ),

    new SlashCommandBuilder().setName('previous').setDescription('重播本首或返回上一首'),
    new SlashCommandBuilder().setName('stop').setDescription('停止播放並清空佇列'),
    new SlashCommandBuilder().setName('join').setDescription('讓機器人加入你所在的語音頻道'),
    new SlashCommandBuilder().setName('leave').setDescription('讓機器人離開語音頻道（保留佇列）'),

    new SlashCommandBuilder()
      .setName('seek')
      .setDescription('跳轉至指定播放時間')
      .addStringOption((opt) =>
        opt.setName('time').setDescription('目標時間，例如 1:30 或 90').setRequired(true),
      ),

    new SlashCommandBuilder()
      .setName('volume')
      .setDescription('調整播放音量 (0 - 150%)')
      .addIntegerOption((opt) =>
        opt.setName('percent').setDescription('音量百分比 (0-150)').setMinValue(0).setMaxValue(150).setRequired(true),
      ),

    new SlashCommandBuilder()
      .setName('loop')
      .setDescription('設定循環播放模式')
      .addStringOption((opt) =>
        opt
          .setName('mode')
          .setDescription('循環模式')
          .setRequired(true)
          .addChoices(
            { name: '關閉循環', value: 'off' },
            { name: '單曲循環', value: 'track' },
            { name: '佇列循環', value: 'queue' },
          ),
      ),

    new SlashCommandBuilder().setName('shuffle').setDescription('隨機打亂待播佇列順序'),
    new SlashCommandBuilder().setName('nowplaying').setDescription('顯示目前播放狀態與完整互動控制面板'),
    new SlashCommandBuilder().setName('queue').setDescription('顯示目前佇列並提供個人專屬移除選單按鈕'),

    new SlashCommandBuilder()
      .setName('remove')
      .setDescription('依序號移除佇列中的單首歌曲')
      .addIntegerOption((opt) =>
        opt.setName('index').setDescription('佇列中的曲目序號（從 1 開始）').setMinValue(1).setRequired(true),
      ),

    new SlashCommandBuilder()
      .setName('move')
      .setDescription('調整佇列中曲目的播放順序')
      .addIntegerOption((opt) =>
        opt.setName('from').setDescription('原本序號（從 1 開始）').setMinValue(1).setRequired(true),
      )
      .addIntegerOption((opt) =>
        opt.setName('to').setDescription('目標序號（從 1 開始）').setMinValue(1).setRequired(true),
      ),

    new SlashCommandBuilder().setName('clear').setDescription('清空目前待播佇列'),

    new SlashCommandBuilder()
      .setName('default-playlist')
      .setDescription('管理無歌曲播放時自動播放的預設播放清單')
      .addSubcommand((sub) =>
        sub
          .setName('view')
          .setDescription('檢視本伺服器的預設播放清單與設定狀態')
          .addIntegerOption((opt) =>
            opt.setName('page').setDescription('頁數（預設第 1 頁）').setMinValue(1),
          ),
      )
      .addSubcommand((sub) =>
        sub
          .setName('add')
          .setDescription('加入歌曲或匯入合輯至預設播放清單')
          .addStringOption((opt) =>
            opt
              .setName('query')
              .setDescription('YouTube / Spotify 連結、合輯網址，或搜尋關鍵字')
              .setRequired(true),
          )
          .addBooleanOption((opt) =>
            opt
              .setName('import_all')
              .setDescription('貼上播放清單／合輯網址時直接全部匯入（預設開啟勾選選單）'),
          ),
      )
      .addSubcommand((sub) =>
        sub
          .setName('remove')
          .setDescription('依序號移除預設播放清單中的單首歌曲')
          .addIntegerOption((opt) =>
            opt
              .setName('index')
              .setDescription('預設播放清單中的曲目序號（從 1 開始）')
              .setMinValue(1)
              .setRequired(true),
          ),
      )
      .addSubcommand((sub) =>
        sub.setName('clear').setDescription('清空本伺服器的預設播放清單'),
      )
      .addSubcommand((sub) =>
        sub
          .setName('config')
          .setDescription('調整預設播放清單的啟用開關、順序模式與點歌插播設定')
          .addBooleanOption((opt) =>
            opt.setName('enabled').setDescription('是否啟用無歌曲播放時自動播放預設清單'),
          )
          .addStringOption((opt) =>
            opt
              .setName('mode')
              .setDescription('預設播放清單的播放順序')
              .addChoices(
                { name: '隨機播放（不重複一輪）', value: 'shuffle' },
                { name: '依序循環播放', value: 'sequential' },
              ),
          )
          .addBooleanOption((opt) =>
            opt
              .setName('interrupt_on_request')
              .setDescription('播預設清單時若有人新點歌，是否立即切歌插播'),
          ),
      )
      .addSubcommand((sub) =>
        sub.setName('play').setDescription('立即開始播放本伺服器的預設播放清單'),
      ),

    new SlashCommandBuilder()
      .setName('cache')
      .setDescription('檢視或清理本機音樂快取（YouTube 與 Spotify 分開管理）')
      .addStringOption((opt) =>
        opt
          .setName('action')
          .setDescription('執行動作')
          .setRequired(true)
          .addChoices(
            { name: '檢視快取狀態', value: 'status' },
            { name: '清理未使用的快取檔案', value: 'prune' },
          ),
      )
      .addStringOption((opt) =>
        opt
          .setName('target')
          .setDescription('目標快取範圍（預設為全部）')
          .addChoices(
            { name: '全部（YouTube + Spotify）', value: 'all' },
            { name: '僅 YouTube 緩存', value: 'youtube' },
            { name: '僅 Spotify 快取', value: 'spotify' },
          ),
      ),

    new SlashCommandBuilder()
      .setName('spotify')
      .setDescription('管理 Spotify 直連播放與 Spotify Connect 投放模式')
      .addSubcommand((sub) =>
        sub
          .setName('connect')
          .setDescription('加入你所在的語音頻道並開啟 Spotify Connect App 投放模式'),
      )
      .addSubcommand((sub) =>
        sub.setName('disconnect').setDescription('關閉本伺服器的 Spotify Connect 投放模式'),
      )
      .addSubcommand((sub) =>
        sub.setName('status').setDescription('檢視 Spotify 直連引擎連線狀態與裝置授權資訊'),
      ),

    new SlashCommandBuilder()
      .setName('setup-channel')
      .setDescription('設定並部署常駐「播放狀態控制頻道」（支援直接貼入連結點歌）')
      .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
      .addChannelOption((opt) =>
        opt
          .setName('channel')
          .setDescription('目標文字頻道（不指定則使用目前頻道）')
          .addChannelTypes(ChannelType.GuildText),
      ),

    new SlashCommandBuilder()
      .setName('settings')
      .setDescription('檢視或修改本伺服器的音樂機器人設定')
      .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
      .addSubcommand((sub) => sub.setName('view').setDescription('檢視目前所有設定'))
      .addSubcommand((sub) =>
        sub
          .setName('playback')
          .setDescription('設定標準化音量、預設音量、無人自動退出與回房續播')
          .addBooleanOption((opt) =>
            opt.setName('normalize_volume').setDescription('是否開啟 EBU R128 標準化音量'),
          )
          .addNumberOption((opt) =>
            opt
              .setName('normalize_target_lufs')
              .setDescription('標準化音量目標響度 (-24 到 -5 LUFS，預設 -14)')
              .setMinValue(-24)
              .setMaxValue(-5),
          )
          .addIntegerOption((opt) =>
            opt.setName('default_volume').setDescription('預設音量 (0-150%)').setMinValue(0).setMaxValue(150),
          )
          .addIntegerOption((opt) =>
            opt
              .setName('empty_timeout_sec')
              .setDescription('頻道無人後多久自動退出（秒，0 為永不自動退出）')
              .setMinValue(0)
              .setMaxValue(86400),
          )
          .addBooleanOption((opt) =>
            opt.setName('auto_resume').setDescription('無人暫停後有人回房是否自動續播'),
          )
          .addRoleOption((opt) =>
            opt.setName('dj_role').setDescription('指定 DJ 身分組（限制控制權限）'),
          )
          .addBooleanOption((opt) =>
            opt.setName('clear_dj_role').setDescription('清除 DJ 身分組限制'),
          )
          .addBooleanOption((opt) =>
            opt
              .setName('require_same_voice_channel')
              .setDescription('是否限制必須與機器人在同一個語音頻道才能點歌與控制播放'),
          )
          .addStringOption((opt) =>
            opt
              .setName('source_mode')
              .setDescription('設定伺服器播放音源模式（預設 YouTube 模式）')
              .addChoices(
                { name: 'YouTube 模式（預設）', value: 'youtube' },
                { name: 'Spotify 模式（純直連）', value: 'spotify' },
                { name: '雙模式（YouTube + Spotify）', value: 'dual' },
              ),
          ),
      )
      .addSubcommand((sub) =>
        sub
          .setName('fade')
          .setDescription('設定暫停／繼續與接下一首歌時的淡出淡入效果及秒數')
          .addBooleanOption((opt) =>
            opt.setName('pause_fade_enabled').setDescription('是否開啟暫停／繼續時的淡出淡入'),
          )
          .addNumberOption((opt) =>
            opt
              .setName('pause_fade_sec')
              .setDescription('暫停／繼續淡出淡入秒數（0.1 - 5 秒，預設 0.8）')
              .setMinValue(0.1)
              .setMaxValue(5),
          )
          .addBooleanOption((opt) =>
            opt.setName('track_fade_enabled').setDescription('是否開啟接下一首歌時的淡出淡入'),
          )
          .addStringOption((opt) =>
            opt
              .setName('track_fade_mode')
              .setDescription('接下一首歌時的過渡模式')
              .addChoices(
                { name: '依序淡出再淡入 (sequential)', value: 'sequential' },
                { name: '重疊交錯混音 (crossfade)', value: 'crossfade' },
              ),
          )
          .addNumberOption((opt) =>
            opt
              .setName('track_fade_sec')
              .setDescription('接下一首歌淡出淡入秒數（0.5 - 15 秒，預設 3）')
              .setMinValue(0.5)
              .setMaxValue(15),
          ),
      )
      .addSubcommand((sub) =>
        sub
          .setName('channels')
          .setDescription('設定操作紀錄回復模式、紀錄頻道與控制頻道直接貼連結點歌')
          .addStringOption((opt) =>
            opt
              .setName('reply_mode')
              .setDescription('操作回饋回覆方式')
              .addChoices(
                { name: '僅操作者可見 (Ephemeral)', value: 'ephemeral' },
                { name: '公開回覆於觸發頻道', value: 'channel' },
                { name: '公開回覆並自動刪除', value: 'channel_autodelete' },
                { name: '靜默（僅更新面板與紀錄）', value: 'silent' },
              ),
          )
          .addIntegerOption((opt) =>
            opt.setName('reply_delete_sec').setDescription('公開回覆自動刪除秒數 (2-300)').setMinValue(2).setMaxValue(300),
          )
          .addBooleanOption((opt) =>
            opt.setName('ephemeral_auto_delete').setDescription('啟用或停用私人操作通知自動刪除'),
          )
          .addIntegerOption((opt) =>
            opt.setName('ephemeral_delete_sec').setDescription('私人通知自動刪除秒數 (2-300)').setMinValue(2).setMaxValue(300),
          )
          .addChannelOption((opt) =>
            opt
              .setName('log_channel')
              .setDescription('操作紀錄同步發送頻道')
              .addChannelTypes(ChannelType.GuildText),
          )
          .addBooleanOption((opt) => opt.setName('log_enabled').setDescription('是否啟用 Discord 操作紀錄頻道'))
          .addBooleanOption((opt) =>
            opt
              .setName('control_direct_request')
              .setDescription('是否允許在控制頻道底部輸入欄直接貼入連結點歌'),
          )
          .addBooleanOption((opt) =>
            opt
              .setName('control_remove_reactions')
              .setDescription('是否自動移除使用者對播放控制面板按的表情符號反應'),
          ),
      )
      .addSubcommand((sub) =>
        sub
          .setName('rpc')
          .setDescription('設定播放時的 RPC（Bot 活動狀態與語音頻道狀態列）')
          .addBooleanOption((opt) =>
            opt.setName('voice_status_enabled').setDescription('是否於語音頻道狀態列顯示播放中曲目'),
          )
          .addStringOption((opt) =>
            opt
              .setName('voice_status_template')
              .setDescription('語音頻道狀態格式（可用 {title}、{author}）'),
          )
          .addBooleanOption((opt) =>
            opt.setName('bot_presence_enabled').setDescription('（全域）是否於 Bot 活動狀態顯示播放中曲目'),
          ),
      )
      .addSubcommand((sub) =>
        sub
          .setName('web')
          .setDescription('設定可從設定面板取得限時網頁控制台連結的身分組與有效時間')
          .addRoleOption((opt) =>
            opt
              .setName('web_access_role')
              .setDescription('指定可取得限時網頁控制台連結的身分組'),
          )
          .addBooleanOption((opt) =>
            opt
              .setName('clear_web_access_role')
              .setDescription('清除限時網頁存取身分組（恢復僅限管理員）'),
          )
          .addIntegerOption((opt) =>
            opt
              .setName('ttl_minutes')
              .setDescription('限時網頁連結與登入有效分鐘數（5 - 1440 分鐘，預設 30）')
              .setMinValue(5)
              .setMaxValue(1440),
          ),
      ),
  ];

  return commands.map((c) => c.toJSON());
}

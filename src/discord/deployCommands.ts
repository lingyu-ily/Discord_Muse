import { REST, Routes } from 'discord.js';
import { pathToFileURL } from 'node:url';
import { loadConfig } from '../config.js';
import { buildSlashCommands } from './commands.js';

export async function registerSlashCommands(
  token: string,
  clientId: string,
  devGuildId?: string,
): Promise<number> {
  const rest = new REST({ version: '10' }).setToken(token);
  const body = buildSlashCommands();

  if (devGuildId && devGuildId.trim().length > 0) {
    await rest.put(Routes.applicationGuildCommands(clientId, devGuildId.trim()), { body });
    console.log(`[Discord] 已註冊 ${body.length} 個 Slash 指令至開發伺服器 ${devGuildId.trim()}`);
  } else {
    await rest.put(Routes.applicationCommands(clientId), { body });
    console.log(`[Discord] 已註冊 ${body.length} 個全域 Slash 指令`);
  }

  return body.length;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cfg = loadConfig();
  if (!cfg.discordToken || !cfg.discordClientId) {
    console.error('缺少 DISCORD_TOKEN 或 DISCORD_CLIENT_ID，無法註冊指令。');
    process.exit(1);
  }
  registerSlashCommands(cfg.discordToken, cfg.discordClientId, cfg.discordDevGuildId).catch((err) => {
    console.error('註冊指令失敗:', err);
    process.exit(1);
  });
}

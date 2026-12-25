import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

test('Calagopus PTDL_v2 Egg JSON is structurally valid and internally consistent', () => {
  const eggPath = path.resolve(process.cwd(), 'calagopus', 'egg-discord-muse.json');
  assert.ok(fs.existsSync(eggPath), 'Egg JSON file must exist');

  const egg = JSON.parse(fs.readFileSync(eggPath, 'utf8')) as {
    meta: { version: string };
    name: string;
    docker_images: Record<string, string>;
    startup: string;
    config: { files: string; startup: string; logs: string; stop: string };
    scripts: { installation: { script: string; container: string; entrypoint: string } };
    variables: Array<{ env_variable: string; name: string; rules: string }>;
  };

  assert.equal(egg.meta.version, 'PTDL_v2');
  assert.ok(egg.name.length > 0);
  assert.ok(Object.keys(egg.docker_images).length >= 1);

  // Validate nested JSON strings in config
  assert.doesNotThrow(() => JSON.parse(egg.config.files));
  const startupCfg = JSON.parse(egg.config.startup) as { done?: string };
  assert.equal(startupCfg.done, 'Discord Muse is ready');
  assert.doesNotThrow(() => JSON.parse(egg.config.logs));
  assert.equal(egg.config.stop, '^C');

  // Validate installation script fields
  assert.ok(egg.scripts.installation.script.includes('yt-dlp'));
  assert.ok(egg.scripts.installation.script.includes('npm run build'));
  assert.equal(egg.scripts.installation.entrypoint, 'bash');

  // Ensure every custom {{VAR}} referenced in startup is defined in variables (except built-in SERVER_PORT)
  const definedVars = new Set(egg.variables.map((v) => v.env_variable));
  const builtinVars = new Set(['SERVER_PORT', 'SERVER_MEMORY', 'SERVER_IP']);
  const refs = [...egg.startup.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]);
  for (const ref of refs) {
    assert.ok(
      definedVars.has(ref) || builtinVars.has(ref),
      `Startup references undefined variable {{${ref}}}`,
    );
  }

  for (const requiredVar of [
    'DISCORD_TOKEN',
    'DISCORD_CLIENT_ID',
    'FLUXER_TOKEN',
    'FLUXER_INSTANCE_URL',
    'FLUXER_PREFIX',
    'WEB_ADMIN_PASSWORD',
  ]) {
    assert.ok(definedVars.has(requiredVar), `Missing required egg variable ${requiredVar}`);
  }
});

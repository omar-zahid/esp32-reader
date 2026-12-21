import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseEnv } from 'node:util';

// Pass only the Worker bindings to Wrangler, even if .env contains other credentials.
const env = parseEnv(readFileSync(new URL('../.env', import.meta.url), 'utf8'));
const { secrets } = JSON.parse(readFileSync(new URL('wrangler.jsonc', import.meta.url), 'utf8'));
const bindings = {};
for (const name of secrets.required) {
  if (!env[name]) throw new Error(`Missing ${name} in the root .env`);
  bindings[name] = env[name];
}
if (env.EMQX_PORT && env.EMQX_PORT !== '8883') throw new Error('Firmware requires EMQX_PORT=8883.');
if (!/^[a-f0-9]{64}$/.test(env.MQTT_WEBHOOK_TOKEN)) throw new Error('Invalid MQTT_WEBHOOK_TOKEN format.');
if (!/^https:\/\/[a-z0-9.-]+(:\d+)?\/api\/v5\/?$/i.test(env.EMQX_API_ENDPOINT)) {
  throw new Error('Expected an HTTPS EMQX_API_ENDPOINT ending in /api/v5.');
}

const dir = mkdtempSync(join(tmpdir(), 'esp32-worker-'));
const file = join(dir, 'bindings.json');
try {
  writeFileSync(file, JSON.stringify(bindings), { mode: 0o600 });
  execFileSync('wrangler', ['deploy', '--secrets-file', file, ...process.argv.slice(2)], { stdio: 'inherit' });
} finally {
  unlinkSync(file);
  rmdirSync(dir);
}

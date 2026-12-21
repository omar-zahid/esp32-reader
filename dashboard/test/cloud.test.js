import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { convertV4MiniflareOptions, Miniflare, Response } from 'miniflare';

const origin = 'https://board.example';

function next(socket) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('WebSocket message timeout')), 3000);
    socket.addEventListener('message', ({ data }) => {
      clearTimeout(timer);
      resolve(data);
    }, { once: true });
  });
}

test('Access, device presence, persistent history and confirmed commands', { timeout: 20000 }, async (t) => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const key = await exportJWK(publicKey);
  const issuer = 'https://test.cloudflareaccess.com';
  const audience = 'sensor-test';
  const jwt = await new SignJWT({ email: 'tester@example.org' }).setProtectedHeader({ alg: 'RS256' })
    .setIssuer(issuer).setAudience(audience).setExpirationTime('5m').sign(privateKey);
  const deviceToken = 'a'.repeat(64);
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    scriptPath: '.wrangler/check/worker.js',
    compatibilityDate: '2026-06-01',
    durableObjects: { BOARDS: { className: 'Board', useSQLite: true } },
    d1Databases: ['DB'],
    bindings: { ACCESS_ISSUER: issuer, ACCESS_AUD: audience, DEVICE_TOKEN: deviceToken },
    outboundService(request) {
      assert.equal(request.url, `${issuer}/cdn-cgi/access/certs`);
      return Response.json({ keys: [key] });
    },
  }));
  t.after(() => mf.dispose());
  const db = await mf.getD1Database('DB');
  await db.prepare(await readFile('schema.sql', 'utf8')).run();
  const old = { t: Date.now() - 120000, ms: 1000, buzzer_on: false, button_pressed: false };
  await db.prepare('INSERT INTO readings VALUES (?, ?)').bind(old.t, JSON.stringify(old)).run();
  const headers = { Origin: origin, 'Cf-Access-Jwt-Assertion': jwt };
  const open = (path, auth) => mf.dispatchFetch(origin + path, { headers: { Upgrade: 'websocket', ...auth } });
  const command = () => mf.dispatchFetch(`${origin}/api/buzzer`, {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: '{"on":true}',
  });
  assert.equal((await open('/ws/device', headers)).status, 403);
  assert.equal((await open('/ws/live', {})).status, 403);
  assert.equal((await open('/ws/live', { ...headers, Origin: 'https://other.example' })).status, 403);
  assert.equal((await command()).status, 503);

  const board = (await open('/ws/device', { Authorization: `Bearer ${deviceToken}` })).webSocket;
  const initial = next(board);
  board.accept();
  assert.equal(await initial, 'stream idle');
  const live = next(board);
  const page = (await open('/ws/live', headers)).webSocket;
  const init = next(page);
  page.accept();
  assert.equal(await live, 'stream live');
  assert.deepEqual(JSON.parse(await init).data.history, [old]);

  const network = next(page);
  board.send(JSON.stringify({ network: { ssid_hex: '4c6162', state: 'connected', age_s: 0 } }));
  assert.equal(JSON.parse(await network).data.ssid, 'Lab');
  const reading = next(page);
  board.send(JSON.stringify({ ms: 2000, buzzer_on: false, button_pressed: false }));
  assert.equal(JSON.parse(await reading).data.ms, 2000);
  const instruction = next(board);
  const reply = command();
  const [action, id, expires, value] = (await instruction).split(' ');
  assert.equal(action, 'buzzer');
  assert.equal(value, 'on');
  assert.ok(Number(expires) >= Math.floor(Date.now() / 1000));
  board.send(JSON.stringify({ ack: id, on: true }));
  assert.equal((await reply).status, 204);
  assert.equal((await db.prepare('SELECT count(*) AS n FROM readings').first()).n, 2);
  const rejected = next(board);
  const secondReply = command();
  const secondId = (await rejected).split(' ')[1];
  board.send(JSON.stringify({ ack: id, on: true }));
  board.send(JSON.stringify({ ack: secondId, on: false }));
  assert.equal((await secondReply).status, 409);
  const idle = next(board);
  page.close(1000);
  assert.equal(await idle, 'stream idle');
  board.close(1000);
});

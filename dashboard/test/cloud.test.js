import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { convertV4MiniflareOptions, Miniflare, Response } from 'miniflare';
import { configureBoard } from '../src/usbSetup.js';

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

test('USB pairing sends only the broker hostname and encoded board password', async () => {
  const writes = [];
  const writer = { write: (bytes) => writes.push(new TextDecoder().decode(bytes)), releaseLock() {} };
  const port = { writable: { getWriter: () => writer } };
  await configureBoard(port, { broker: 'Lab.example', mqttPassword: 'a b\n' });
  assert.deepEqual(writes, ['mqtt pair lab.example 6120620a\n']);
  await assert.rejects(configureBoard(port, { broker: 'host.example\nwifi forget', mqttPassword: 'a' }));
  await assert.rejects(configureBoard(port, { broker: 'host.example', mqttPassword: 'a'.repeat(97) }));
  assert.equal(writes.length, 1);
});

test('Access, broker webhook, timestamped batches, events and acknowledged commands', { timeout: 20000 }, async (t) => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const key = await exportJWK(publicKey);
  const issuer = 'https://test.cloudflareaccess.com';
  const audience = 'sensor-test';
  const jwt = await new SignJWT({ email: 'tester@example.org' }).setProtectedHeader({ alg: 'RS256' })
    .setIssuer(issuer).setAudience(audience).setExpirationTime('5m').sign(privateKey);
  const webhook = 'a'.repeat(64);
  const publishURL = 'https://broker.example:8443/api/v5/publish';
  const published = [];
  let subscribers = true;
  async function instruction() {
    for (let i = 0; !published.length && i < 100; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    const packet = published.shift();
    assert.equal(packet?.topic, 'devices/esp32-001/commands');
    assert.equal(packet.qos, 1);
    assert.equal(packet.retain, false);
    return packet.payload;
  }
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    scriptPath: '.wrangler/check/worker.js',
    compatibilityDate: '2026-06-01',
    durableObjects: { BOARDS: { className: 'Board', useSQLite: true } },
    d1Databases: ['DB'],
    bindings: { ACCESS_ISSUER: issuer, ACCESS_AUD: audience, MQTT_WEBHOOK_TOKEN: webhook,
      EMQX_ADDRESS: 'broker.example', EMQX_API_ENDPOINT: 'https://broker.example:8443/api/v5/',
      EMQX_APP_ID: 'app', EMQX_APP_SECRET: 'test-only' },
    async outboundService(request) {
      if (request.url === publishURL) {
        assert.equal(request.method, 'POST');
        assert.equal(request.headers.get('Authorization'), `Basic ${btoa('app:test-only')}`);
        published.push(await request.json());
        return subscribers ? Response.json({ id: 'accepted' }) : Response.json({ reason_code: 16 }, { status: 202 });
      }
      assert.equal(request.url, `${issuer}/cdn-cgi/access/certs`);
      return Response.json({ keys: [key] });
    },
  }));
  t.after(() => mf.dispose());
  const db = await mf.getD1Database('DB');
  await db.prepare(await readFile('schema.sql', 'utf8')).run();
  const old = { t: Date.now() - 3600000, ms: 1000, buzzer_on: false, button_pressed: false };
  await db.prepare('INSERT INTO readings VALUES (?, ?)').bind(old.t, JSON.stringify(old)).run();
  const headers = { Origin: origin, 'Cf-Access-Jwt-Assertion': jwt };
  const open = (path, auth) => mf.dispatchFetch(origin + path, { headers: { Upgrade: 'websocket', ...auth } });
  const command = () => mf.dispatchFetch(`${origin}/api/buzzer`, {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: '{"on":true}',
  });
  const deliver = (kind, data, at = Date.now(), token = webhook) => mf.dispatchFetch(`${origin}/api/mqtt`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}` },
    body: JSON.stringify({ topic: `devices/esp32-001/up/${kind}`, at, data }),
  });
  assert.equal((await deliver('status', { online: true }, Date.now(), 'bad')).status, 403);
  assert.equal((await deliver('bogus', {})).status, 400);
  assert.equal((await deliver('telemetry', { rows: [] })).status, 400);
  assert.equal((await open('/ws/device', { Authorization: `Bearer ${webhook}` })).status, 403);
  assert.equal((await open('/ws/live', {})).status, 403);
  assert.equal((await open('/ws/live', { ...headers, Origin: 'https://other.example' })).status, 403);
  assert.equal((await command()).status, 503);

  const page = (await open('/ws/live', headers)).webSocket;
  const init = next(page);
  page.accept();
  const initial = JSON.parse(await init).data;
  assert.deepEqual(initial, { broker: 'broker.example', connected: false, history: [old] });
  const alive = next(page);
  page.send('live');
  assert.equal(JSON.parse(await alive).event, 'heartbeat');
  const [mode, until] = (await instruction()).split(' ');
  assert.equal(mode, 'live');
  assert.ok(Number(until) > Date.now() / 1000 + 25);
  const seen = [];
  page.addEventListener('message', ({ data }) => seen.push(JSON.parse(data)));
  const batch = (t) => ({
    rows: Array.from({ length: 10 }, (_, i) => [t - 900 + i * 100, 1000 + i * 100, null, 1, 0, 0]),
    shake_threshold_g: 2.5, shake_window_ms: 600, dht22: null, gps: null,
  });
  const late = Date.now() - 14000;
  assert.equal((await deliver('telemetry', batch(late))).status, 200);
  assert.equal((await command()).status, 503);
  assert.equal((await db.prepare('SELECT max(t) AS t FROM readings').first()).t, late);
  const edge = { t: late - 10, sample: { ...old, interval_peak_g: 3, shake_threshold_g: 2.5, buzzer_on: true } };
  await deliver('event', edge);
  await deliver('event', edge);
  assert.equal((await db.prepare('SELECT count(*) AS n FROM readings').first()).n, 3);
  assert.equal(seen.length, 0);
  const now = Date.now();
  const reading = next(page);
  const fresh = batch(now);
  fresh.info = { network: { ssid_hex: '4c6162', state: 'connected', age_s: 0 } };
  assert.equal((await deliver('telemetry', fresh)).status, 200);
  assert.deepEqual(JSON.parse(await reading).data.map((s) => s.t), fresh.rows.map(([t]) => t));
  await deliver('telemetry', fresh);
  assert.equal(seen.filter((m) => m.event === 'samples').length, 1);
  assert.equal(seen.find((m) => m.event === 'network').data.ssid, 'Lab');
  const reply = command();
  const [action, id, expires, value] = (await instruction()).split(' ');
  assert.equal(action, 'buzzer');
  assert.equal(value, 'on');
  assert.ok(Number(expires) >= Math.floor(Date.now() / 1000));
  assert.equal((await command()).status, 409);
  await deliver('ack', { ack: id, on: true });
  assert.equal((await reply).status, 204);
  assert.equal((await db.prepare('SELECT count(*) AS n FROM readings').first()).n, 4);
  const secondReply = command();
  const secondId = (await instruction()).split(' ')[1];
  await deliver('ack', { ack: id, on: true });
  await deliver('ack', { ack: secondId, on: false });
  assert.equal((await secondReply).status, 409);
  subscribers = false;
  assert.equal((await command()).status, 503);
  const offline = next(page);
  await deliver('status', { online: false });
  assert.deepEqual(JSON.parse(await offline), { event: 'presence', data: false });
  assert.equal((await command()).status, 503);
  await instruction();
  const back = next(page);
  const restart = Date.now() + 1;
  await deliver('status', { online: true }, restart);
  assert.deepEqual(JSON.parse(await back), { event: 'presence', data: true });
  await deliver('telemetry', fresh, restart - 1);
  assert.equal((await command()).status, 503);
  subscribers = true;
  const heartbeat = next(page);
  page.send('live');
  assert.equal(JSON.parse(await heartbeat).event, 'heartbeat');
  assert.match(await instruction(), /^live /);
  const resumed = next(page);
  const rebooted = batch(restart + 100);
  rebooted.rows = [[restart + 100, 100, null, 1, 0, 0]];
  await deliver('telemetry', rebooted, restart + 100);
  assert.equal(JSON.parse(await resumed).data[0].ms, 100);
  page.close(1000);
});

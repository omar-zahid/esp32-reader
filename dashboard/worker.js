import { DurableObject } from 'cloudflare:workers';
import { createRemoteJWKSet, jwtVerify } from 'jose';

const HISTORY_MS = 30 * 60_000;
const SUMMARY_MS = 10_000;
const FRESH_MS = 2000;
const ROOT = 'devices/esp32-001';
const encoder = new TextEncoder();
let accessKeys;

async function signedIn(request, env) {
  const token = request.headers.get('Cf-Access-Jwt-Assertion');
  if (!token || !env.ACCESS_AUD || !/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(env.ACCESS_ISSUER)) return false;
  try {
    accessKeys ??= createRemoteJWKSet(new URL('/cdn-cgi/access/certs', env.ACCESS_ISSUER));
    const { payload } = await jwtVerify(token, accessKeys, {
      issuer: env.ACCESS_ISSUER, audience: env.ACCESS_AUD, algorithms: ['RS256'], requiredClaims: ['exp', 'email'],
    });
    return Boolean(payload.email);
  } catch {
    return false;
  }
}

function validWebhook(request, env) {
  if (!/^[a-f0-9]{64}$/.test(env.MQTT_WEBHOOK_TOKEN)) return false;
  const supplied = encoder.encode(request.headers.get('Authorization') ?? '');
  const expected = encoder.encode(`Bearer ${env.MQTT_WEBHOOK_TOKEN}`);
  return supplied.length === expected.length && crypto.subtle.timingSafeEqual(supplied, expected);
}

async function publish(env, payload) {
  if (!env.EMQX_APP_ID || !env.EMQX_APP_SECRET) return false;
  try {
    const url = new URL(env.EMQX_API_ENDPOINT);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return false;
    url.pathname = `${url.pathname.replace(/\/+$/, '')}/publish`;
    const response = await fetch(url, {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(2500),
      headers: {
        Authorization: `Basic ${btoa(`${env.EMQX_APP_ID}:${env.EMQX_APP_SECRET}`)}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ topic: `${ROOT}/commands`, payload, qos: 1, retain: false }),
    });
    // EMQX returns 202 when there is no matching subscriber.
    return response.status === 200 && !!(await response.json()).id;
  } catch {
    return false;
  }
}

export default {
  async fetch(request, env) {
    const { pathname, origin } = new URL(request.url);
    if (pathname === '/api/mqtt') {
      if (!validWebhook(request, env)) return new Response('Access denied.', { status: 403 });
      if (request.method !== 'POST') return new Response('POST required.', { status: 405 });
      if (Number(request.headers.get('Content-Length')) > 16384) return new Response(null, { status: 413 });
      const body = await request.text();
      if (body.length > 16384) return new Response(null, { status: 413 });
      return env.BOARDS.getByName('esp32-001').fetch('https://board/ingest', { method: 'POST', body });
    }
    if (!(await signedIn(request, env))) {
      return new Response('Access denied.', { status: 403 });
    }
    if (pathname !== '/ws/live' && pathname !== '/api/buzzer') return env.ASSETS.fetch(request);
    if (request.headers.get('Origin') !== origin) return new Response('Invalid origin.', { status: 403 });
    const board = env.BOARDS.getByName('esp32-001');
    if (pathname === '/api/buzzer') {
      if (request.method !== 'POST' || request.headers.get('Content-Type') !== 'application/json') {
        return new Response('POST JSON required.', { status: 400 });
      }
      const body = await request.json().catch(() => null);
      if (typeof body?.on !== 'boolean') return new Response('Choose on or off.', { status: 400 });
      return board.fetch('https://board/buzzer', { method: 'POST', body: body.on ? 'on' : 'off' });
    }
    if (request.method !== 'GET' || request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('WebSocket required.', { status: 426 });
    }
    return board.fetch('https://board/ws/live', { headers: { Upgrade: 'websocket' } });
  },

  async scheduled(_, env) {
    await env.DB.prepare('DELETE FROM readings WHERE t < ?').bind(Date.now() - 7 * 86_400_000).run();
  },
};

function fromHex(hex) {
  if (typeof hex !== 'string' || !/^(?:[0-9a-f]{2})+$/.test(hex)) return '';
  return new TextDecoder().decode(Uint8Array.from(hex.match(/../g), (pair) => parseInt(pair, 16)));
}

function networkStatus(n) {
  const fields = fromHex(n.weather_hex).split('|');
  return {
    state: n.state, ssid: fromHex(n.ssid_hex), ip: n.ip, rssi: n.rssi, saved: n.saved,
    weatherState: n.weather_state, weather: fields.length === 6 ? fields : null,
    updatedAt: Date.now() - n.age_s * 1000,
  };
}

function validSample(s) {
  const vector = (v) => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite);
  return Number.isSafeInteger(s?.t) && s.t <= Date.now() + 1000 && s.t >= Date.now() - 7 * 86_400_000
    && Number.isFinite(s.ms) && typeof s.buzzer_on === 'boolean' && typeof s.button_pressed === 'boolean'
    && Number.isFinite(s.interval_peak_g) && Number.isFinite(s.shake_threshold_g)
    && (!s.mpu6050 || (vector(s.mpu6050.accel_g) && vector(s.mpu6050.gyro_dps)
      && Number.isFinite(s.mpu6050.temp_c) && Number.isFinite(s.mpu6050.peak_g)))
    && (!s.dht22 || [s.dht22.temp_c, s.dht22.humidity_pct].every(Number.isFinite))
    && (!s.gps?.utc || typeof s.gps.utc === 'string')
    && (!s.gps?.fix || [s.gps.lat, s.gps.lon, s.gps.alt_m, s.gps.speed_kmh].every(Number.isFinite));
}

// One object owns both ends of the connection. Only D1 history survives eviction.
export class Board extends DurableObject {
  recent = [];
  lastSample = 0;
  lastSignal = 0;
  lastPresence = 0;
  lastLease = 0;
  offline = false;
  lastWrite = 0;
  peak = 0;
  pending = null;

  viewers() {
    return this.ctx.getWebSockets('viewer').filter((s) => s.readyState === WebSocket.OPEN);
  }

  broadcast(event, data) {
    const message = JSON.stringify({ event, data });
    for (const viewer of this.viewers()) viewer.send(message);
  }

  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === '/buzzer') return this.command(await request.text());
    if (path === '/ingest') return this.ingest(await request.json().catch(() => null));
    let rows = [];
    try {
      rows = (await this.env.DB.prepare('SELECT sample FROM readings WHERE t >= ? OR t = (SELECT MAX(t) FROM readings) ORDER BY t DESC LIMIT 1000')
        .bind(Date.now() - HISTORY_MS).all()).results;
    } catch {
      console.error('D1 history unavailable');
    }
    const history = new Map(rows.reverse().map((r) => {
      const s = JSON.parse(r.sample);
      return [s.t, s];
    }));
    for (const s of this.recent) if (s.t >= Date.now() - HISTORY_MS) history.set(s.t, s);
    const [client, socket] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(socket, ['viewer']);
    const data = { broker: this.env.EMQX_ADDRESS, connected: !this.offline && Date.now() - this.lastSample <= FRESH_MS,
      history: Array.from(history.values()).sort((a, b) => a.t - b.t) };
    socket.send(JSON.stringify({ event: 'init', data }));
    return new Response(null, { status: 101, webSocket: client });
  }

  // Viewers renew a short lease. Closing a tab, losing connectivity or
  // hibernating the object cannot leave the device in live mode indefinitely.
  async webSocketMessage(socket, message) {
    if (message !== 'live') {
      socket.close(1008, 'Invalid message');
      return;
    }
    socket.send(JSON.stringify({ event: 'heartbeat' }));
    if (Date.now() - this.lastLease < 10000) return;
    this.lastLease = Date.now();
    if (!await publish(this.env, `live ${Math.floor(Date.now() / 1000) + 35}`)) {
      this.lastLease = 0;
      socket.send(JSON.stringify({ event: 'leaseError' }));
    }
  }

  command(value) {
    if (this.offline || Date.now() - this.lastSample > FRESH_MS) return new Response('No fresh reading.', { status: 503 });
    if (this.pending) return new Response('Another command is in progress.', { status: 409 });
    const id = crypto.randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.cancelCommand(), 3500);
      this.pending = { id, on: value === 'on', resolve, timer };
      this.ctx.waitUntil(publish(this.env, `buzzer ${id} ${Math.floor(Date.now() / 1000) + 3} ${value}`)
        .then((ok) => {
          if (!ok && this.pending?.id === id) this.cancelCommand('Broker could not deliver the command.', 503);
        }));
    });
  }

  cancelCommand(reason = 'No confirmation from the board.', status = 504) {
    if (!this.pending) return;
    clearTimeout(this.pending.timer);
    this.pending.resolve(new Response(reason, { status }));
    this.pending = null;
  }

  async ingest(envelope) {
    const { topic, at, data } = envelope ?? {};
    const invalid = () => new Response('Invalid MQTT message.', { status: 400 });
    if (!Number.isSafeInteger(at) || at > Date.now() + 5000 || !data) return invalid();
    if (topic === `${ROOT}/up/ack`) {
      if (this.pending && data.ack === this.pending.id && typeof data.on === 'boolean') {
        clearTimeout(this.pending.timer);
        this.pending.resolve(data.on === this.pending.on
          ? new Response(null, { status: 204 })
          : new Response('Board did not apply the command. Check the button.', { status: 409 }));
        this.pending = null;
      }
      return new Response('OK');
    }
    if (topic === `${ROOT}/up/status`) {
      if (typeof data.online !== 'boolean') return invalid();
      if (at > this.lastSignal && Date.now() - at < 60000) {
        this.lastPresence = at;
        this.lastSignal = at;
        this.offline = !data.online;
        this.lastLease = 0;
        this.lastSample = 0;
        this.cancelCommand('Device connection changed.', 503);
        this.broadcast('presence', data.online);
      }
      return new Response('OK');
    }
    const edge = topic === `${ROOT}/up/event`;
    if (!edge && topic !== `${ROOT}/up/telemetry`) return invalid();
    if (!edge && (!Array.isArray(data.rows) || !data.rows.length || data.rows.length > 10 ||
        !data.rows.every((r) => Array.isArray(r) && r.length === 6 && [0, 1].includes(r[4]) && [0, 1].includes(r[5])))) {
      return invalid();
    }
    const samples = edge ? [{ ...data.sample, t: data.t }] : data.rows.map(([t, ms, mpu6050, peak, button, buzzer]) => ({
      t, ms, mpu6050, interval_peak_g: peak, button_pressed: !!button, buzzer_on: !!buzzer,
      dht22: data.dht22, gps: data.gps, shake_threshold_g: data.shake_threshold_g, shake_window_ms: data.shake_window_ms,
    }));
    if (!samples.every(validSample)) return invalid();
    samples.sort((a, b) => a.t - b.t);
    const now = Date.now();
    if (edge) {
      // QoS 1 redeliveries and delayed events belong in history exactly once.
      await this.save(samples[0]);
    }
    if (at < this.lastPresence || (this.offline && at === this.lastPresence)) return new Response('OK');
    const accepted = [];
    for (const sample of samples) {
      if (Date.now() - sample.t > FRESH_MS || sample.t <= this.lastSample) continue;
      this.lastSample = sample.t;
      this.lastSignal = Math.max(this.lastSignal, at);
      this.offline = false;
      this.recent.push(sample);
      accepted.push(sample);
      this.peak = Math.max(this.peak, sample.interval_peak_g);
    }
    if (accepted.length) {
      while (this.recent[0].t < now - 60000) this.recent.shift();
      this.broadcast('samples', accepted);
      if (data.info?.network) this.broadcast('network', networkStatus(data.info.network));
    }
    const newest = samples.at(-1);
    if (!edge && newest.t - this.lastWrite >= SUMMARY_MS) {
      const summary = { ...newest };
      const peak = Math.max(this.peak, ...samples.map((s) => s.interval_peak_g));
      if (summary.mpu6050) summary.mpu6050 = { ...summary.mpu6050, peak_g: peak };
      this.peak = 0;
      this.lastWrite = newest.t;
      await this.save(summary);
    }
    return new Response('OK');
  }

  async save(sample) {
    await this.env.DB.prepare('INSERT OR IGNORE INTO readings (t, sample) VALUES (?, ?)')
      .bind(sample.t, JSON.stringify(sample)).run();
  }
}

import { DurableObject } from 'cloudflare:workers';
import { createRemoteJWKSet, jwtVerify } from 'jose';

const HISTORY_MS = 30 * 60_000;
const SUMMARY_MS = 10_000;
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

function validDevice(request, env) {
  if (!/^[a-f0-9]{64}$/.test(env.DEVICE_TOKEN)) return false;
  const supplied = encoder.encode(request.headers.get('Authorization') ?? '');
  const expected = encoder.encode(`Bearer ${env.DEVICE_TOKEN}`);
  return supplied.length === expected.length && crypto.subtle.timingSafeEqual(supplied, expected);
}

export default {
  async fetch(request, env) {
    const { pathname, origin } = new URL(request.url);
    const device = pathname === '/ws/device';
    if (device ? !validDevice(request, env) : !(await signedIn(request, env))) {
      return new Response('Access denied.', { status: 403 });
    }
    if (!device && pathname !== '/ws/live' && pathname !== '/api/buzzer') return env.ASSETS.fetch(request);
    if (!device && request.headers.get('Origin') !== origin) return new Response('Invalid origin.', { status: 403 });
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
    // Do not forward Access cookies or device credentials to the relay.
    return board.fetch(`https://board${pathname}`, { headers: { Upgrade: 'websocket' } });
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
  return Number.isFinite(s?.ms) && typeof s.buzzer_on === 'boolean' && typeof s.button_pressed === 'boolean'
    && (!s.mpu6050 || (vector(s.mpu6050.accel_g) && vector(s.mpu6050.gyro_dps) && Number.isFinite(s.mpu6050.temp_c)))
    && (!s.dht22 || [s.dht22.temp_c, s.dht22.humidity_pct].every(Number.isFinite))
    && (!s.gps?.fix || [s.gps.lat, s.gps.lon, s.gps.alt_m, s.gps.speed_kmh].every(Number.isFinite));
}

// One object owns both ends of the connection. Only D1 history survives eviction.
export class Board extends DurableObject {
  recent = [];
  lastReceived = 0;
  lastWrite = 0;
  peak = 0;
  pending = null;

  sockets(tag) {
    return this.ctx.getWebSockets(tag).filter((s) => s.readyState === WebSocket.OPEN);
  }

  broadcast(event, data) {
    const message = JSON.stringify({ event, data });
    for (const viewer of this.sockets('viewer')) viewer.send(message);
  }

  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === '/buzzer') return this.command(await request.text());
    const [client, socket] = Object.values(new WebSocketPair());
    if (path === '/ws/device') {
      for (const old of this.sockets('device')) old.close(1000, 'Reconnected');
      this.cancelCommand();
      this.lastReceived = 0;
      this.ctx.acceptWebSocket(socket, ['device']);
      socket.send(this.sockets('viewer').length ? 'stream live' : 'stream idle');
      this.broadcast('presence', true);
    } else {
      let rows = [];
      try {
        rows = (await this.env.DB.prepare('SELECT sample FROM readings WHERE t >= ? ORDER BY t DESC LIMIT 1000')
          .bind(Date.now() - HISTORY_MS).all()).results;
      } catch {
        console.error('D1 history unavailable');
      }
      const recent = this.recent.filter((s) => s.t >= Date.now() - HISTORY_MS);
      const history = rows.reverse().map((r) => JSON.parse(r.sample))
        .filter((s) => !recent.length || s.t < recent[0].t).concat(recent);
      const [device] = this.sockets('device');
      this.ctx.acceptWebSocket(socket, ['viewer']);
      socket.send(JSON.stringify({ event: 'init', data: { connected: !!device, history } }));
      device?.send('stream live');
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  command(value) {
    const [device] = this.sockets('device');
    if (!device || Date.now() - this.lastReceived > 3000) return new Response('Board offline.', { status: 503 });
    if (this.pending) return new Response('Another command is in progress.', { status: 409 });
    const id = crypto.randomUUID();
    device.send(`buzzer ${id} ${Math.floor(Date.now() / 1000) + 3} ${value}`);
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.cancelCommand(), 3500);
      this.pending = { id, on: value === 'on', resolve, timer };
    });
  }

  cancelCommand() {
    if (!this.pending) return;
    clearTimeout(this.pending.timer);
    this.pending.resolve(new Response('No confirmation from the board.', { status: 504 }));
    this.pending = null;
  }

  async webSocketMessage(socket, message) {
    if (socket !== this.sockets('device')[0] || typeof message !== 'string' || message.length > 1500) {
      socket.close(1008, 'Invalid sender or frame');
      return;
    }
    let data;
    try { data = JSON.parse(message); } catch { return; }
    if (data?.ack && data.ack === this.pending?.id) {
      clearTimeout(this.pending.timer);
      this.pending.resolve(data.on === this.pending.on
        ? new Response(null, { status: 204 })
        : new Response('Board did not apply the command. Check the button.', { status: 409 }));
      this.pending = null;
      return;
    }
    if (data?.network) {
      this.broadcast('network', networkStatus(data.network));
      return;
    }
    if (!validSample(data)) return;
    this.lastReceived = Date.now();
    const previous = this.recent.at(-1);
    const t = Math.max(this.lastReceived, (previous?.t ?? 0) + 1);
    const sample = { ...data, t };
    if (!this.sockets('viewer').length && sample.mpu6050 && Number.isFinite(sample.interval_peak_g)) {
      sample.mpu6050.peak_g = sample.interval_peak_g;
    }
    this.recent.push(sample);
    while (this.recent[0].t < t - 60_000) this.recent.shift();
    this.broadcast('sample', sample);

    // Keep impact peaks between summaries and persist button/alarm edges immediately.
    this.peak = Math.max(this.peak, sample.interval_peak_g ?? sample.mpu6050?.peak_g ?? 0);
    if (t - this.lastWrite < SUMMARY_MS && previous?.buzzer_on === sample.buzzer_on
        && previous?.button_pressed === sample.button_pressed) return;
    const summary = { ...sample };
    if (sample.mpu6050) summary.mpu6050 = { ...sample.mpu6050, peak_g: this.peak };
    this.peak = 0;
    this.lastWrite = t;
    await this.env.DB.prepare('INSERT OR REPLACE INTO readings (t, sample) VALUES (?, ?)')
      .bind(t, JSON.stringify(summary)).run().catch(() => console.error('D1 write failed'));
  }

  webSocketClose(socket) {
    if (this.ctx.getTags(socket).includes('device')) {
      if (!this.sockets('device').some((s) => s !== socket)) {
        this.cancelCommand();
        this.broadcast('presence', false);
      }
    } else if (!this.sockets('viewer').some((s) => s !== socket)) {
      this.sockets('device')[0]?.send('stream idle');
    }
  }

  webSocketError(socket) {
    this.webSocketClose(socket);
  }
}

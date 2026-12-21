import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { stat } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const SERIAL_PATH = process.env.SERIAL_PORT ?? '/dev/cu.usbserial-0001';
const HTTP_PORT = Number(process.env.PORT ?? 3000);
const DIST = path.join(path.dirname(fileURLToPath(import.meta.url)), 'dist');
const HISTORY_MS = 30 * 60_000;
const RETRY_MS = 2_000;
const CLOCK_RESYNC_MS = 500;
const STTY_FILE_FLAG = process.platform === 'darwin' ? '-f' : '-F';
const OPEN_ERRORS = {
  ENOENT: 'device not found (check the USB cable)',
  EBUSY: 'port is in use by another program',
  EACCES: 'permission denied',
};
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.map': 'application/json',
  '.woff2': 'font/woff2',
};

const clients = new Set();
const history = [];
const write = promisify(fs.write);
let port = null;
let network = null;
let pendingScan = null;
let serial = { connected: false, path: SERIAL_PATH, error: 'not opened yet' };
let clockOffset = null;
let lastT = 0;

function send(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function broadcast(event, data) {
  for (const res of clients) send(res, event, data);
}

function setSerial(connected, error = null) {
  if (serial.connected === connected && serial.error === error) return;
  serial = { connected, path: SERIAL_PATH, error };
  console.log(connected ? `serial: reading ${SERIAL_PATH}` : `serial: ${SERIAL_PATH} unavailable (${error})`);
  broadcast('serial', serial);
}

function trim(buffer, cutoff) {
  while (buffer.length && buffer[0].t < cutoff) buffer.shift();
}

function timestamp(deviceMs) {
  const now = Date.now();
  const lag = clockOffset === null ? Infinity : now - (clockOffset + deviceMs);
  if (lag < 0 || lag > CLOCK_RESYNC_MS) clockOffset = now - deviceMs;
  lastT = Math.max(clockOffset + deviceMs, lastT + 1);
  return lastT;
}

function finishScan(error) {
  if (!pendingScan) return;
  const { results, timer, resolve } = pendingScan;
  pendingScan = null;
  clearTimeout(timer);
  const networks = Array.from(results, ([ssid, rssi]) => ({ ssid, rssi }));
  resolve({ error, networks: networks.sort((a, b) => b.rssi - a.rssi) });
}

function onScanItem({ done, error, ssid_hex, rssi }) {
  if (!pendingScan) return;
  if (done) {
    finishScan(error === 'connecting' ? 'Wait for the connection attempt to finish.'
      : error ? 'Wi-Fi scan failed. Try refreshing.' : null);
    return;
  }
  if (typeof ssid_hex !== 'string' || !/^(?:[0-9a-f]{2}){1,32}$/.test(ssid_hex) || !Number.isInteger(rssi)) return;
  const ssid = Buffer.from(ssid_hex, 'hex').toString('utf8');
  if (/[\0\r\n]/.test(ssid) || Buffer.from(ssid).toString('hex') !== ssid_hex) return;
  const results = pendingScan.results;
  if (!results.has(ssid) || rssi > results.get(ssid)) results.set(ssid, rssi);
}

function onLine(line) {
  if (!line.startsWith('{')) return;
  let sample;
  try {
    sample = JSON.parse(line);
  } catch {
    return;
  }
  if (sample?.wifi_scan) {
    onScanItem(sample.wifi_scan);
    return;
  }
  if (typeof sample?.network?.state === 'string') {
    const { state, ssid_hex, ip, rssi, saved, weather_state, weather_hex, age_s } = sample.network;
    const decode = (hex) => typeof hex === 'string' ? Buffer.from(hex, 'hex').toString('utf8') : '';
    const fields = decode(weather_hex).split('|');
    network = {
      state, ssid: decode(ssid_hex), ip, rssi, saved, canScan: sample.network.can_scan === true, weatherState: weather_state,
      weather: fields.length === 6 ? fields : null,
      updatedAt: Date.now() - age_s * 1000,
      receivedAt: Date.now(),
    };
    broadcast('network', network);
    return;
  }
  if (typeof sample?.ms !== 'number') return;
  sample.t = timestamp(sample.ms);
  history.push(sample);
  trim(history, sample.t - HISTORY_MS);
  broadcast('sample', sample);
}

function retrySerial(error) {
  finishScan('Board disconnected during scan.');
  port = null;
  network = null;
  setSerial(false, error);
  setTimeout(openSerial, RETRY_MS);
}

function openSerial() {
  let fd;
  try {
    fd = fs.openSync(SERIAL_PATH, fs.constants.O_RDWR | fs.constants.O_NOCTTY);
    execFileSync('stty', [STTY_FILE_FLAG, SERIAL_PATH, '115200', 'raw', 'cs8', '-parenb', '-cstopb', '-echo', 'clocal', '-hupcl']);
  } catch (err) {
    if (fd !== undefined) fs.closeSync(fd);
    retrySerial(OPEN_ERRORS[err.code] ?? err.message);
    return;
  }
  const stream = fs.createReadStream(null, { fd });
  port = stream;
  stream.on('error', (err) => console.error(`serial error: ${err.message}`));
  stream.on('close', () => retrySerial('port closed'));
  readline.createInterface({ input: stream }).on('line', onLine).on('error', () => stream.destroy());
  setSerial(true);
}

function commandFor(pathname, body) {
  if (pathname === '/api/buzzer') {
    if (typeof body?.on !== 'boolean') throw new Error('Choose on or off.');
    return body.on ? 'buzzer on' : 'buzzer off';
  }
  if (body?.forget === true) return 'wifi forget';
  if (body?.scan === true) return 'wifi scan';
  const valid = (s, min, max) => typeof s === 'string' && !s.includes('\0')
    && Buffer.byteLength(s) >= min && Buffer.byteLength(s) <= max;
  if (!valid(body?.ssid, 1, 32)) throw new Error('Network name must be 1–32 bytes.');
  if (!valid(body.password, 8, 63)) throw new Error('Password must be 8–63 bytes.');
  const hex = (s) => Buffer.from(s).toString('hex');
  return `wifi connect ${hex(body.ssid)} ${hex(body.password)}`;
}

async function writeCommand(command) {
  const line = Buffer.from(`${command}\n`);
  const { bytesWritten } = await write(port.fd, line);
  if (bytesWritten !== line.length) throw new Error('Incomplete serial write.');
}

function scanNetworks() {
  // Share one radio scan across simultaneous requests. Never put SSIDs in sample history.
  if (pendingScan) return pendingScan.promise;
  const { promise, resolve } = Promise.withResolvers();
  const timer = setTimeout(() => finishScan('Scan timed out. Try refreshing.'), 10000);
  pendingScan = { promise, resolve, timer, results: new Map() };
  writeCommand('wifi scan').catch(() => finishScan('Could not write to the board.'));
  return promise;
}

async function control(req, res, pathname) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.writeHead(405, { Allow: 'POST' }).end();
  const { host, origin } = req.headers;
  if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host) || (origin && origin !== `http://${host}`)) {
    return res.writeHead(403).end('Use the local dashboard.');
  }
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') return res.writeHead(415).end();
  let json = '';
  let command;
  try {
    req.setEncoding('utf8');
    for await (const chunk of req) {
      json += chunk;
      if (json.length > 1024) return res.writeHead(413).end('Request too large.');
    }
    command = commandFor(pathname, JSON.parse(json));
  } catch (err) {
    return res.writeHead(400).end(err instanceof SyntaxError ? 'Invalid JSON.' : err.message);
  }
  const latest = history.at(-1);
  if (!port || port.destroyed || typeof latest?.buzzer_on !== 'boolean' || Date.now() - latest.t > 2000 ||
      (pathname === '/api/wifi' && (!network || Date.now() - network.receivedAt > 3500))) {
    return res.writeHead(503).end('No live board with compatible firmware.');
  }
  if (command === 'wifi scan') {
    if (!network.canScan) return res.writeHead(409).end('Update the board firmware to scan.');
    const { error, networks } = await scanNetworks();
    if (error) return res.writeHead(503).end(error);
    return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(networks));
  }
  try {
    await writeCommand(command);
    res.writeHead(202).end();
  } catch {
    res.writeHead(503).end('Could not write to the board.');
  }
}

const server = http.createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://localhost');
  if (pathname === '/api/buzzer' || pathname === '/api/wifi') return control(req, res, pathname);
  if (pathname === '/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    send(res, 'init', { serial, history, network });
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }
  try {
    const file = path.join(DIST, pathname === '/' ? 'index.html' : decodeURIComponent(pathname));
    if (!file.startsWith(DIST + path.sep) || !(await stat(file)).isFile()) throw new Error('not a file');
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found');
  }
});

setInterval(() => {
  for (const res of clients) res.write(': ping\n\n');
}, 15_000);

server.listen(HTTP_PORT, '127.0.0.1', () => {
  console.log(`dashboard: http://localhost:${HTTP_PORT}`);
  openSerial();
});

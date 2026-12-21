// Only provisioning uses Web Serial. Credentials never go to a dashboard API.
const encoder = new TextEncoder();
const hex = (s) => Array.from(encoder.encode(s), (byte) => byte.toString(16).padStart(2, '0')).join('');
const decode = (s) => new TextDecoder().decode(Uint8Array.from(s.match(/../g) ?? [], (b) => parseInt(b, 16)));
let pendingScan = null;

function finishScan(error) {
  if (!pendingScan) return;
  const { results, timer, resolve, reject } = pendingScan;
  pendingScan = null;
  clearTimeout(timer);
  const networks = Array.from(results, ([ssid, rssi]) => ({ ssid, rssi }));
  if (error) reject(new Error(error));
  else resolve(networks.sort((a, b) => b.rssi - a.rssi));
}

function onScanItem({ done, error, ssid_hex, rssi }) {
  if (!pendingScan) return;
  if (done) {
    finishScan(error === 'connecting' ? 'Wait for the connection attempt to finish.'
      : error ? 'Wi-Fi scan failed. Try refreshing.' : null);
    return;
  }
  if (typeof ssid_hex !== 'string' || !/^(?:[0-9a-f]{2}){1,32}$/.test(ssid_hex) || !Number.isInteger(rssi)) return;
  const ssid = decode(ssid_hex);
  if (/[\0\r\n]/.test(ssid) || hex(ssid) !== ssid_hex) return;
  const results = pendingScan.results;
  if (!results.has(ssid) || rssi > results.get(ssid)) results.set(ssid, rssi);
}

function onLine(line, onNetwork) {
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
    const { state, ssid_hex, saved, can_scan, cloud, mqtt } = sample.network;
    onNetwork({ state, ssid: decode(ssid_hex), saved, canScan: can_scan, cloud: mqtt ? cloud : null });
  }
}

export async function readSetup(port, signal, onNetwork) {
  const reader = port.readable.getReader();
  const decoder = new TextDecoder();
  const cancel = () => reader.cancel().catch(() => {});
  signal.addEventListener('abort', cancel);
  let buffer = '';
  try {
    while (!signal.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop().slice(-2048);
      for (const line of lines) onLine(line, onNetwork);
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    finishScan('Board disconnected during scan.');
    reader.releaseLock();
    await port.close();
  }
}

function commandFor(body) {
  if (body.broker !== undefined) {
    const host = body.broker.trim().toLowerCase();
    if (host.length > 127 || !/^[a-z0-9][a-z0-9.-]*\.[a-z]+$/.test(host)) {
      throw new Error('Enter the MQTT hostname without a port or protocol.');
    }
    if (!body.mqttPassword || body.mqttPassword.includes('\0') || encoder.encode(body.mqttPassword).length > 96) {
      throw new Error('MQTT password must be 1–96 bytes.');
    }
    return `mqtt pair ${host} ${hex(body.mqttPassword)}`;
  }
  if (body?.forget === true) return 'wifi forget';
  if (body?.scan === true) return 'wifi scan';
  const valid = (s, min, max) => typeof s === 'string' && !s.includes('\0')
    && encoder.encode(s).length >= min && encoder.encode(s).length <= max;
  if (!valid(body?.ssid, 1, 32)) throw new Error('Network name must be 1–32 bytes.');
  if (!valid(body.password, 8, 63)) throw new Error('Password must be 8–63 bytes.');
  return `wifi connect ${hex(body.ssid)} ${hex(body.password)}`;
}

export async function configureBoard(port, data) {
  const writer = port.writable.getWriter();
  try {
    await writer.write(encoder.encode(`${commandFor(data)}\n`));
  } finally {
    writer.releaseLock();
  }
}

export function scanNetworks(port) {
  if (pendingScan) return pendingScan.promise;
  const { promise, resolve, reject } = Promise.withResolvers();
  const timer = setTimeout(() => finishScan('Scan timed out. Try refreshing.'), 10000);
  pendingScan = { promise, resolve, reject, timer, results: new Map() };
  configureBoard(port, { scan: true }).catch(() => finishScan('Could not write to the board.'));
  return promise;
}

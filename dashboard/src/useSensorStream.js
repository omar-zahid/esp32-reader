import { useEffect, useRef, useState } from 'react';

const HISTORY_MS = 30 * 60_000;
const TICK_MS = 100;
const STALE_MS = 2_000;
const RATE_WINDOW_MS = 5_000;
const TAIL_SAMPLES = 20;

function trim(buffer, cutoff) {
  let n = 0;
  while (n < buffer.length && buffer[n].t < cutoff) n++;
  if (n) buffer.splice(0, n);
}

function sampleRate(history, now) {
  let first = history.length;
  while (first > 0 && history[first - 1].t > now - RATE_WINDOW_MS) first--;
  const count = history.length - first;
  if (count < 2) return 0;
  return Math.round(((count - 1) * 1000) / (history.at(-1).t - history[first].t));
}

function lastWindow(history, rangeMs) {
  if (!history.length) return [];
  const cutoff = history.at(-1).t - rangeMs;
  let first = history.length;
  while (first > 0 && history[first - 1].t >= cutoff) first--;
  return history.slice(first);
}

export function useSensorStream(rangeMs, refreshMs) {
  const buffer = useRef({ history: [], dirty: false });
  const [tail, setTail] = useState([]);
  const [samples, setSamples] = useState([]);
  const [link, setLink] = useState({ online: null, connected: false, stale: true, rate: 0 });
  const [button, setButton] = useState({ presses: 0, lastPressAt: null });
  const [network, setNetwork] = useState(null);

  useEffect(() => {
    const b = buffer.current;
    let socket, retry;
    let delay = 1000;
    function requestLive() {
      if (!document.hidden && socket.readyState === WebSocket.OPEN) socket.send('live');
    }
    function receive(message) {
      const { event, data } = JSON.parse(message.data);
      if (event === 'init') {
        delay = 1000;
        b.lastSample = 0;
        b.history = data.history;
        b.dirty = true;
        setNetwork(null);
        setTail([]);
        setLink({ online: true, connected: data.connected, stale: true, rate: 0, broker: data.broker });
        requestLive();
        return;
      }
      if (event === 'leaseError') {
        setLink((l) => ({ ...l, leaseError: true }));
        return;
      }
      if (event === 'network') return setNetwork({ ...data, receivedAt: Date.now() });
      if (event === 'presence') {
        b.lastSample = 0;
        setNetwork(null);
        setTail([]);
        setLink((l) => ({ ...l, connected: data, stale: true, rate: 0 }));
        if (data) requestLive();
        return;
      }
      if (event !== 'samples') return;
      for (const sample of data) {
        if (sample.t <= (b.history.at(-1)?.t ?? 0)) continue;
        if (sample.button_pressed && b.history.length && !b.history.at(-1).button_pressed) {
          setButton((p) => ({ presses: p.presses + 1, lastPressAt: sample.t }));
        }
        b.history.push(sample);
        b.lastSample = sample.t;
      }
      trim(b.history, Date.now() - HISTORY_MS);
      b.dirty = true;
      setTail(b.history.slice(-TAIL_SAMPLES));
      setLink((l) => ({ ...l, connected: true, leaseError: false, stale: Date.now() - b.lastSample > STALE_MS }));
    }
    function connect() {
      socket = new WebSocket('/ws/live');
      socket.onmessage = receive;
      socket.onclose = () => {
        setLink((l) => ({ ...l, online: false, connected: false }));
        retry = setTimeout(connect, delay);
        delay = Math.min(delay * 2, 30000);
      };
    }
    connect();
    const renew = setInterval(requestLive, 15000);
    document.addEventListener('visibilitychange', requestLive);
    return () => {
      clearInterval(renew);
      document.removeEventListener('visibilitychange', requestLive);
      clearTimeout(retry);
      socket.onclose = null;
      socket.close();
    };
  }, []);

  useEffect(() => {
    const b = buffer.current;
    let refreshedAt = 0;
    const refresh = () => {
      b.dirty = false;
      refreshedAt = Date.now();
      setSamples(lastWindow(b.history, rangeMs));
    };
    refresh();
    const timer = setInterval(() => {
      const now = Date.now();
      if (b.dirty && now - refreshedAt >= refreshMs - TICK_MS / 2) refresh();
      const stale = !b.lastSample || now - b.lastSample > STALE_MS;
      const rate = stale ? 0 : sampleRate(b.history, b.history.at(-1)?.t);
      setLink((l) => (l.stale === stale && l.rate === rate ? l : { ...l, stale, rate }));
    }, TICK_MS);
    return () => clearInterval(timer);
  }, [rangeMs, refreshMs]);

  return { tail, samples, link, button, network: link.online && !link.stale && Date.now() - network?.receivedAt < 15000 ? network : null };
}

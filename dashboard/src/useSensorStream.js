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
  const [link, setLink] = useState({ online: null, serial: null, stale: true, rate: 0 });
  const [button, setButton] = useState({ presses: 0, lastPressAt: null });
  const [network, setNetwork] = useState(null);

  useEffect(() => {
    const b = buffer.current;
    const source = new EventSource('/events');
    source.onerror = () => setLink((l) => ({ ...l, online: false }));
    source.addEventListener('init', (e) => {
      const data = JSON.parse(e.data);
      b.history = data.history;
      setNetwork(data.network);
      b.dirty = true;
      setTail(b.history.slice(-TAIL_SAMPLES));
      setLink((l) => ({ ...l, online: true, serial: data.serial }));
    });
    source.addEventListener('network', (e) => setNetwork(JSON.parse(e.data)));
    source.addEventListener('serial', (e) => {
      const serial = JSON.parse(e.data);
      if (!serial.connected) setNetwork(null);
      setLink((l) => ({ ...l, serial }));
    });
    source.addEventListener('sample', (e) => {
      const sample = JSON.parse(e.data);
      if (sample.button_pressed && b.history.length && !b.history.at(-1).button_pressed) {
        setButton((p) => ({ presses: p.presses + 1, lastPressAt: sample.t }));
      }
      b.history.push(sample);
      trim(b.history, sample.t - HISTORY_MS);
      b.dirty = true;
      setTail(b.history.slice(-TAIL_SAMPLES));
    });
    return () => source.close();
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
      const stale = !b.history.length || now - b.history.at(-1).t > STALE_MS;
      const rate = stale ? 0 : sampleRate(b.history, now);
      setLink((l) => (l.stale === stale && l.rate === rate ? l : { ...l, stale, rate }));
    }, TICK_MS);
    return () => clearInterval(timer);
  }, [rangeMs, refreshMs]);

  return { tail, samples, link, button, network: Date.now() - network?.receivedAt < 3500 ? network : null };
}

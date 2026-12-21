import { useEffect, useRef, useState } from 'react';
import { mergeHistory, watchStream } from './recovery.js';

const HISTORY_MS = 30 * 60_000;
const TICK_MS = 100;
const RATE_WINDOW_MS = 5_000;
const TAIL_SAMPLES = 20;

function trim(buffer, cutoff) {
  let n = 0;
  while (n < buffer.length && buffer[n].t < cutoff) n++;
  if (n) buffer.splice(0, n);
}

function sampleRate(history, now) {
  let first = history.length;
  while (first > 0 && history[first - 1].t > now - RATE_WINDOW_MS) {
    if (history[first]?.ms < history[first - 1].ms) break;
    first--;
  }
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
  const [link, setLink] = useState({ online: null, connected: false, age: 0, rate: 0 });
  const [button, setButton] = useState({ presses: 0, lastPressAt: null });
  const [network, setNetwork] = useState(null);

  useEffect(() => {
    const b = buffer.current;
    b.started = Date.now();
    return watchStream((event, data) => {
      if (event === 'init') {
        b.history = mergeHistory(b.history, data.history);
        b.dirty = true;
        setTail(b.history.slice(-TAIL_SAMPLES));
        const age = Math.max(0, Math.floor((Date.now() - (b.history.at(-1)?.t ?? b.started)) / 1000));
        setLink({ online: true, connected: false, age, rate: 0, broker: data.broker });
        return;
      }
      if (event === 'close' || event === 'presence') {
        b.resumeUntil = event === 'presence' && data ? Date.now() + 10000 : 0;
        setLink((l) => ({ ...l, online: event !== 'close', connected: false, resuming: !!b.resumeUntil }));
        return;
      }
      if (event === 'network') return setNetwork({ ...data, receivedAt: Date.now() });
      if (event !== 'samples') return;
      const previous = b.history.at(-1);
      for (const sample of data) {
        if (sample.t <= (b.history.at(-1)?.t ?? 0)) continue;
        if (sample.button_pressed && b.history.length && !b.history.at(-1).button_pressed) {
          setButton((p) => ({ presses: p.presses + 1, lastPressAt: sample.t }));
        }
        b.history.push(sample);
      }
      const latest = b.history.at(-1);
      if (latest === previous) return;
      b.resumeUntil = 0;
      trim(b.history, Date.now() - HISTORY_MS);
      b.dirty = true;
      setTail(b.history.slice(-TAIL_SAMPLES));
      const age = Math.max(0, Math.floor((Date.now() - latest.t) / 1000));
      const rate = sampleRate(b.history, latest.t);
      setLink((l) => ({ ...l, connected: true, resuming: false, age, rate }));
    });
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
      const age = Math.max(0, Math.floor((now - (b.history.at(-1)?.t ?? b.started)) / 1000));
      const resuming = now < b.resumeUntil;
      setLink((l) => (l.age === age && l.resuming === resuming ? l : { ...l, age, resuming }));
    }, TICK_MS);
    return () => clearInterval(timer);
  }, [rangeMs, refreshMs]);

  return { tail, samples, link, button, network };
}

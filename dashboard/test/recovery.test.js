import assert from 'node:assert/strict';
import { test } from 'node:test';
import { linkStatus, mergeHistory, watchStream } from '../src/recovery.js';

test('display grace never extends the buzzer safety window', () => {
  const link = { online: true, connected: true, rate: 10 };
  const at = (age, changes) => linkStatus({ ...link, age, ...changes });
  assert.equal(at(1).ready, true);
  assert.equal(at(2).ready, false);
  assert.equal(at(2).label, 'Live · 10 Hz');
  assert.equal(at(3).label, 'Delayed');
  assert.equal(at(10).label, 'Reconnecting');
  assert.equal(at(30).label, 'Offline');
  assert.equal(at(3600, { connected: false, resuming: true }).label, 'Reconnecting');
  assert.equal(at(0, { rate: 0 }).label, 'Live');
  assert.equal(at(0, { connected: false }).ready, false);
  assert.equal(at(0, { online: false }).ready, false);
  assert.equal(at(0, { connected: false }).label, 'Reconnecting');
});

test('reconnection preserves detail and a power cycle uses capture time, not uptime', () => {
  const previous = [{ t: 1000, ms: 60000 }, { t: 1100, ms: 60100 }];
  assert.deepEqual(mergeHistory(previous, []), previous);
  const restarted = { t: 50000, ms: 150 };
  const merged = mergeHistory(previous, [{ t: 1000 }, restarted]);
  assert.deepEqual(merged, [...previous, restarted]);
});

test('a silent socket is replaced, but an offline board with a responsive relay is not', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 1 });
  const sockets = [];
  class Socket {
    static OPEN = 1;
    readyState = 1;
    sent = [];
    constructor() { sockets.push(this); }
    send(message) { this.sent.push(message); }
    close() { this.closed = true; }
    receive(event, data) { this.onmessage({ data: JSON.stringify({ event, data }) }); }
  }
  const events = [];
  const stop = watchStream((event) => events.push(event), Socket, new EventTarget());
  const first = sockets[0];
  first.receive('init', {});
  first.receive('presence', false);
  for (let i = 0; i < 4; i++) {
    t.mock.timers.tick(15000);
    first.receive('heartbeat');
  }
  assert.equal(sockets.length, 1);
  first.receive('presence', true);
  assert.equal(first.sent.length, 6);
  t.mock.timers.tick(45000);
  assert.ok(first.closed);
  assert.ok(events.includes('close'));
  t.mock.timers.tick(1000);
  assert.equal(sockets.length, 2);
  sockets[1].receive('init', {});
  assert.deepEqual(sockets[1].sent, ['live']);
  stop();
  t.mock.timers.tick(60000);
  assert.equal(sockets.length, 2);
});

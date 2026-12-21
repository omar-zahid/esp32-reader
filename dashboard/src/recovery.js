export function linkStatus({ online, connected, age, rate, resuming }) {
  const paused = { ready: false, live: false };
  if (online === null) return { ...paused, tag: 'gray', label: 'Connecting' };
  if (age >= 30 && !resuming) return { ...paused, tag: 'gray', label: 'Offline' };
  if (!online || !connected || age >= 10) return { ...paused, tag: 'warm-gray', label: 'Reconnecting' };
  if (age >= 3) return { ...paused, tag: 'warm-gray', label: 'Delayed' };
  return { ready: age < 2, live: true, tag: 'green', label: rate ? `Live · ${rate} Hz` : 'Live' };
}

export function mergeHistory(previous, incoming) {
  const samples = new Map(incoming.map((s) => [s.t, s]));
  for (const s of previous) samples.set(s.t, s);
  return [...samples.values()].sort((a, b) => a.t - b.t);
}

export function watchStream(receive, Socket = WebSocket, page = document) {
  let socket, retry, lastResponse;
  let delay = 1000;
  function disconnect() {
    socket.onmessage = socket.onclose = null;
    socket.close();
    socket = null;
    receive('close');
    retry = setTimeout(connect, delay);
    delay = Math.min(delay * 2, 30000);
  }
  function requestLive() {
    if (page.hidden || !socket) return;
    if (Date.now() - lastResponse >= 45000) return disconnect();
    if (socket.readyState === Socket.OPEN) socket.send('live');
  }
  function connect() {
    lastResponse = Date.now();
    socket = new Socket('/ws/live');
    socket.onclose = disconnect;
    socket.onmessage = (message) => {
      lastResponse = Date.now();
      const { event, data } = JSON.parse(message.data);
      if (event === 'init') delay = 1000;
      receive(event, data);
      if (event === 'init' || (event === 'presence' && data)) requestLive();
    };
  }
  connect();
  const renew = setInterval(requestLive, 15000);
  page.addEventListener('visibilitychange', requestLive);
  return () => {
    clearInterval(renew);
    page.removeEventListener('visibilitychange', requestLive);
    clearTimeout(retry);
    if (socket) {
      socket.onmessage = socket.onclose = null;
      socket.close();
    }
  };
}

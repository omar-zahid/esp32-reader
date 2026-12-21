import { useEffect, useRef, useState } from 'react';
import { Button, ComboBox, PasswordInput, Tag, TextInput, Tile } from '@carbon/react';
import { Cloud, Rain, Renew, Settings, Sun, VolumeMute, VolumeUp, Wifi } from '@carbon/icons-react';
import { configureBoard, readSetup, scanNetworks } from './usbSetup.js';

async function setBuzzer(on) {
  const response = await fetch('/api/buzzer', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ on }),
    redirect: 'error',
    signal: AbortSignal.timeout(6000),
  });
  if (!response.ok) throw new Error((await response.text()) || 'Command failed.');
}

function Buzzer({ sample, ready }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const on = sample?.buzzer_on;
  const available = ready && typeof on === 'boolean';
  const trigger = sample?.shake_window_ms
    ? `Two peaks above ${sample.shake_threshold_g} g within ${sample.shake_window_ms} ms.`
    : `Triggers above ${sample?.shake_threshold_g} g.`;

  async function toggle(value) {
    setError('');
    setPending(true);
    try {
      await setBuzzer(value);
    } catch (err) {
      setError(err.message);
    } finally {
      setPending(false);
    }
  }

  return (
    <Tile className={`card control${available && on ? ' control--alarm' : ''}`}>
      <div className="card__head">
        <h2 className="card__title">Buzzer</h2>
        <Tag type={available && on ? 'red' : 'gray'}>{available ? (on ? 'On' : 'Off') : 'Paused'}</Tag>
      </div>
      <p className="card__caption">
        {available
          ? `${trigger} Press the board button or turn off here to silence.`
          : !ready ? 'Controls resume with fresh readings.' : 'Update the board firmware to enable controls.'}
      </p>
      {error && <p role="alert" className="control__error">{error}</p>}
      <div className="control__actions">
        <Button size="md" renderIcon={VolumeUp} disabled={!available || on || pending || sample.button_pressed}
          onClick={() => toggle(true)}>Turn on</Button>
        <Button size="md" kind={on ? 'danger' : 'secondary'} renderIcon={VolumeMute}
          disabled={!available || pending} onClick={() => toggle(false)}>Turn off</Button>
      </div>
    </Tile>
  );
}

const WIFI_MESSAGES = {
  idle: 'Connect the ESP32 to a 2.4 GHz network.',
  connecting: 'Connecting to Wi-Fi…',
  not_found: 'Network not found. Retrying automatically.',
  auth_failed: 'Check the password. Retrying automatically.',
  disconnected: 'Connection lost. Retrying automatically.',
  error: 'Could not start Wi-Fi. Check your settings.',
  forget_failed: 'Could not remove the saved network. Try again.',
};

const WEATHER_MESSAGES = {
  offline: 'Connect Wi-Fi to get local conditions directly from the ESP32.',
  syncing: 'Waiting for the board to sync its clock before connecting securely.',
  fetching: 'Fetching conditions over HTTPS…',
  failed: 'Weather unavailable. The board will retry in a minute.',
};

function Weather({ network }) {
  const [location, description, temp, feels, humidity, wind] = network?.weather ?? [];
  const state = network?.weatherState ?? 'offline';
  const Icon = /rain|shower|drizzle/i.test(description) ? Rain : /sun|clear/i.test(description) ? Sun : Cloud;
  return (
    <Tile className="card control">
      <div className="card__head">
        <h2 className="card__title">Local weather</h2>
        <Icon size={24} />
      </div>
      {location && (
        <>
          <div className="weather__reading">{temp} <span>{description}</span></div>
          <p className="card__caption">Feels like {feels} · {humidity} humidity · {wind}</p>
          <p className="kpi__caption">{location} · {new Date(network.updatedAt).toLocaleTimeString()}</p>
        </>
      )}
      {state !== 'ok' && <p className="card__caption">{WEATHER_MESSAGES[state]}</p>}
      <p className="kpi__caption">ESP32 → wttr.in · IP-based location · Every 15 min</p>
    </Tile>
  );
}

function BoardSetup({ broker }) {
  const session = useRef(null);
  const [port, setPort] = useState(null);
  const [network, setNetwork] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => () => session.current?.abort(), []);

  async function attach() {
    const controller = new AbortController();
    session.current = controller;
    setError('');
    try {
      const selected = await navigator.serial.requestPort();
      await selected.open({ baudRate: 115200 });
      setPort(selected);
      await readSetup(selected, controller.signal, setNetwork);
    } catch (err) {
      if (!controller.signal.aborted) setError(err.message);
    } finally {
      setPort(null);
      setNetwork(null);
    }
  }

  async function pair(event) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    event.currentTarget.elements.mqttPassword.value = '';
    setError('');
    try {
      await configureBoard(port, { broker: form.get('broker'), mqttPassword: form.get('mqttPassword') });
    } catch (err) {
      setError(err.message);
    }
  }

  return (
    <Tile className="card wifi-settings" id="wifi-settings">
      <h2 className="card__title">Board setup</h2>
      <p className="card__caption">
        {navigator.serial
          ? 'Use USB once to pair or change Wi-Fi. Monitoring and buzzer controls run over Wi-Fi.'
          : 'For initial USB setup, open this page in Chrome or Edge on a desktop. Wireless monitoring works here.'}
      </p>
      {!port && navigator.serial && <Button size="sm" onClick={attach}>Select USB board</Button>}
      {port && !network && <p role="status">Waiting for the board…</p>}
      {port && network && (
        <>
          <p className="card__caption" role="status">
            {network.state === 'connected' ? `Connected to ${network.ssid}` : WIFI_MESSAGES[network.state]}
            {' · '}Cloud: {network.cloud ?? 'firmware update required'}
          </p>
          {network.cloud && (
            <form onSubmit={pair} autoComplete="off">
              <TextInput id="broker" name="broker" labelText="MQTT broker hostname" required maxLength={127}
                defaultValue={broker} autoCapitalize="none" spellCheck={false} helperText="TLS on port 8883" />
              <PasswordInput id="mqtt-password" name="mqttPassword" labelText="MQTT password for esp32-001"
                required autoComplete="new-password" maxLength={96} />
              <div className="control__actions"><Button type="submit">Pair board</Button></div>
            </form>
          )}
          <WifiSettings network={network} port={port} />
        </>
      )}
      {error && <p role="alert" className="control__error">{error}</p>}
    </Tile>
  );
}

function WifiSettings({ network, port }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [networks, setNetworks] = useState([]);
  const [refresh, setRefresh] = useState(0);
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState('');
  const canScan = network?.canScan && network.state !== 'connecting';

  useEffect(() => {
    if (!canScan) {
      setScanning(false);
      setNetworks([]);
      return;
    }
    const controller = new AbortController();
    setScanning(true);
    setScanError('');
    scanNetworks(port)
      .then((items) => {
        if (!controller.signal.aborted) setNetworks(items);
      })
      .catch((err) => {
        if (!controller.signal.aborted) setScanError(err.message);
      })
      .finally(() => {
        if (!controller.signal.aborted) setScanning(false);
      });
    return () => controller.abort();
  }, [canScan, refresh, port]);

  function scanStatus() {
    if (!network) return 'Waiting for the board.';
    if (!network.canScan) return 'Update the board firmware to scan. You can still enter a network name.';
    if (!canScan) return 'Waiting for the current connection attempt.';
    if (scanning) return 'Scanning nearby networks…';
    if (scanError) return scanError;
    if (!networks.length) return 'No compatible networks found. Enter a name or refresh.';
    return `${networks.length} nearby · Strongest signal first`;
  }

  async function configure(data) {
    setBusy(true);
    setError('');
    try {
      await configureBoard(port, data);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  function submit(event) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    event.currentTarget.elements.password.value = '';
    configure({ ssid: form.get('ssid'), password: form.get('password') });
  }

  return (
    <>
      <div className="card__head">
        <div>
          <h2 className="card__title">Wi-Fi settings</h2>
          <p className="card__caption">Choose a 2.4 GHz WPA2/WPA3 Personal network or type a hidden network name.</p>
        </div>
        <Button kind="ghost" size="sm" renderIcon={Renew} disabled={!canScan || scanning || busy}
          onClick={() => setRefresh((n) => n + 1)}>Refresh</Button>
      </div>
      <p className={scanError && canScan ? 'control__error' : 'card__caption'} role="status">{scanStatus()}</p>
      <form onSubmit={submit} autoComplete="off">
        <ComboBox id="ssid" name="ssid" titleText="Network name (SSID)" placeholder="Select or type a network"
          required maxLength={32} autoCapitalize="none" spellCheck={false} allowCustomValue
          initialSelectedItem={network?.ssid || undefined} items={networks.map(({ ssid }) => ssid)}
          onChange={() => setError('')}
          itemToElement={(ssid) => (
            <span className="wifi-option">
              <span>{ssid}</span>
              <span>{networks.find((item) => item.ssid === ssid)?.rssi} dBm</span>
            </span>
          )} />
        <PasswordInput id="wifi-password" name="password" labelText="Password" required
          autoComplete="new-password" maxLength={63} />
        <div className="control__actions">
          <Button type="submit" renderIcon={Wifi} disabled={busy || scanning || !network}>Connect</Button>
          <Button kind="danger--ghost" type="button" disabled={busy || scanning || !(network?.saved || network?.ssid)}
            onClick={() => configure({ forget: true })}>Forget network</Button>
        </div>
      </form>
      {error && <p role="alert" className="control__error">{error}</p>}
      <p className="kpi__caption">
        The browser sends credentials directly over USB. The board stores them in unencrypted flash.
      </p>
    </>
  );
}

export default function BoardControls({ sample, ready, network, broker }) {
  const [open, setOpen] = useState(false);
  const connected = network?.state === 'connected';
  const connecting = network?.state === 'connecting';
  const current = ready && Date.now() - network?.receivedAt < 15000;

  return (
    <>
      <div className="controls">
        <Buzzer sample={sample} ready={ready} />
        <Tile className="card control">
          <div className="card__head">
            <h2 className="card__title">Board Wi-Fi</h2>
            <Tag type={!current ? 'gray' : connected ? 'green' : connecting ? 'blue' : 'gray'}>
              {!current ? (network ? 'Last known' : 'Waiting') : connected ? 'Connected' : connecting ? 'Connecting' : 'Offline'}
            </Tag>
          </div>
          {network?.ssid && <strong className="control__ssid">{network.ssid}</strong>}
          <p className="card__caption" role="status">
            {connected
              ? `${network.ip}${network.rssi ? ` · ${network.rssi} dBm` : ''}${network.saved ? '' : ' · Not saved'}`
              : WIFI_MESSAGES[network?.state] ?? (sample ? 'Waiting for Wi-Fi status.' : 'Waiting for the board.')}
          </p>
          <div className="control__actions">
            <Button kind="tertiary" size="md" renderIcon={Settings} aria-expanded={open} aria-controls="wifi-settings"
              onClick={() => setOpen(!open)}>
              Board setup
            </Button>
          </div>
        </Tile>
        <Weather network={network} />
      </div>
      {open && <BoardSetup broker={broker} />}
    </>
  );
}

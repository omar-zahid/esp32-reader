import { useEffect, useState } from 'react';
import { Button, ComboBox, PasswordInput, Tag, Tile } from '@carbon/react';
import { Cloud, Rain, Renew, Settings, Sun, VolumeMute, VolumeUp, Wifi } from '@carbon/icons-react';

async function send(path, data, signal = AbortSignal.timeout(4000)) {
  const response = await fetch(`/api/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
    signal,
  });
  if (!response.ok) throw new Error((await response.text()) || 'Command failed.');
  return response;
}

function Buzzer({ sample }) {
  const [pending, setPending] = useState(null);
  const [error, setError] = useState('');
  const on = sample?.buzzer_on;
  const available = typeof on === 'boolean';
  const trigger = sample?.shake_window_ms
    ? `Two peaks above ${sample.shake_threshold_g} g within ${sample.shake_window_ms} ms.`
    : `Triggers above ${sample?.shake_threshold_g} g.`;

  useEffect(() => {
    if (pending === null) return;
    if (pending === on) {
      setPending(null);
      return;
    }
    const timer = setTimeout(() => {
      setError('No confirmation from the board. Check the button and USB link.');
      setPending(null);
    }, 3000);
    return () => clearTimeout(timer);
  }, [on, pending]);

  async function toggle(value) {
    setError('');
    setPending(value);
    try {
      await send('buzzer', { on: value });
    } catch (err) {
      setError(err.message);
      setPending(null);
    }
  }

  return (
    <Tile className={`card control${on ? ' control--alarm' : ''}`}>
      <div className="card__head">
        <h2 className="card__title">Buzzer</h2>
        <Tag type={on ? 'red' : 'gray'}>{available ? (on ? 'On' : 'Off') : 'Unavailable'}</Tag>
      </div>
      <p className="card__caption">
        {available
          ? `${trigger} Press the board button or turn off here to silence.`
          : sample ? 'Update the board firmware to enable controls.' : 'Waiting for the board.'}
      </p>
      {error && <p role="alert" className="control__error">{error}</p>}
      <div className="control__actions">
        <Button size="md" renderIcon={VolumeUp} disabled={!available || on || pending !== null || sample.button_pressed}
          onClick={() => toggle(true)}>Turn on</Button>
        <Button size="md" kind={on ? 'danger' : 'secondary'} renderIcon={VolumeMute}
          disabled={!available || pending === false} onClick={() => toggle(false)}>Turn off</Button>
      </div>
    </Tile>
  );
}

const WIFI_MESSAGES = {
  idle: 'Connect the ESP32 to a 2.4 GHz network.',
  connecting: 'Connecting to Wi-Fi…',
  not_found: 'Network not found. Retrying in 15 seconds.',
  auth_failed: 'Check the password. Retrying in 15 seconds.',
  disconnected: 'Connection lost. Retrying in 15 seconds.',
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

function WifiSettings({ network, close }) {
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
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]);
    setScanning(true);
    setScanError('');
    send('wifi', { scan: true }, signal)
      .then((response) => response.json())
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
  }, [canScan, refresh]);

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
      await send('wifi', data);
      close();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  function submit(event) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    configure({ ssid: form.get('ssid'), password: form.get('password') });
  }

  return (
    <Tile className="card wifi-settings" id="wifi-settings">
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
        Credentials travel over local USB and are saved in unencrypted board flash after connection. The dashboard still uses USB.
      </p>
    </Tile>
  );
}

export default function BoardControls({ sample, network }) {
  const [open, setOpen] = useState(false);
  const connected = network?.state === 'connected';
  const connecting = network?.state === 'connecting';

  return (
    <>
      <div className="controls">
        <Buzzer sample={sample} />
        <Tile className="card control">
          <div className="card__head">
            <h2 className="card__title">Board Wi-Fi</h2>
            <Tag type={connected ? 'green' : connecting ? 'blue' : 'gray'}>
              {connected ? 'Connected' : connecting ? 'Connecting' : 'Offline'}
            </Tag>
          </div>
          {network?.ssid && <strong className="control__ssid">{network.ssid}</strong>}
          <p className="card__caption" role="status">
            {connected
              ? `${network.ip}${network.rssi ? ` · ${network.rssi} dBm` : ''}${network.saved ? '' : ' · Not saved'}`
              : WIFI_MESSAGES[network?.state] ?? (sample ? 'Waiting for Wi-Fi firmware.' : 'Waiting for the board.')}
          </p>
          <div className="control__actions">
            <Button kind="tertiary" size="md" renderIcon={Settings} aria-expanded={open} aria-controls="wifi-settings"
              disabled={!network && !open} onClick={() => setOpen(!open)}>
              Wi-Fi settings
            </Button>
          </div>
        </Tile>
        <Weather network={network} />
      </div>
      {open && <WifiSettings network={network} close={() => setOpen(false)} />}
    </>
  );
}

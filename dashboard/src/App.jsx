import { useEffect, useState } from 'react';
import {
  Column,
  Dropdown,
  Grid,
  Header,
  HeaderGlobalAction,
  HeaderGlobalBar,
  HeaderName,
  InlineNotification,
  Tag,
  Theme,
  Tile,
} from '@carbon/react';
import { Activity, Asleep, Light, RainDrop, Rotate, Temperature } from '@carbon/icons-react';
import { KpiTile, StatCard } from './Cards.jsx';
import BoardControls from './BoardControls.jsx';
import GMeter from './GMeter.jsx';
import TimeSeriesChart from './TimeSeriesChart.jsx';
import { useSensorStream } from './useSensorStream.js';

const AXES = ['X', 'Y', 'Z'];
const magnitude = (vector) => (vector ? Math.hypot(...vector) : null);
const ACCEL_SERIES = [{ group: 'Peak acceleration', value: (s) => s.mpu6050?.peak_g ?? magnitude(s.mpu6050?.accel_g) }];
const GYRO_SERIES = [{ group: 'Total rotation rate', value: (s) => magnitude(s.mpu6050?.gyro_dps) }];
const TEMPERATURE_SERIES = [
  { group: 'Ambient (DHT22)', value: (s) => s.dht22?.temp_c },
  { group: 'Chip (MPU6050)', value: (s) => s.mpu6050?.temp_c },
];
const HUMIDITY_SERIES = [{ group: 'Relative humidity', value: (s) => s.dht22?.humidity_pct }];
const ACCEL_SCALE = { domain: [0, 3.5], tick: 0.5 };
const HIGH_ACCEL_SCALE = { domain: [0, 7], tick: 1 };
const GYRO_SCALE = { domain: [0, 450], tick: 50 };
const TEMPERATURE_SCALE = { minSpan: 2 };
const HUMIDITY_SCALE = { minSpan: 5, limits: [0, 100] };
const OFFLINE_TAG = { type: 'gray', text: 'Offline' };
const MAX_CHART_POINTS = 300;
const RANGES = [
  { label: 'Last 5 seconds', ms: 5_000, refreshMs: 100 },
  { label: 'Last 10 seconds', ms: 10_000, refreshMs: 100 },
  { label: 'Last 30 seconds', ms: 30_000, refreshMs: 250 },
  { label: 'Last 1 minute', ms: 60_000, refreshMs: 250 },
  { label: 'Last 5 minutes', ms: 5 * 60_000, refreshMs: 1_000 },
  { label: 'Last 15 minutes', ms: 15 * 60_000, refreshMs: 1_000 },
  { label: 'Last 30 minutes', ms: 30 * 60_000, refreshMs: 1_000 },
];
const DEFAULT_RANGE_MS = 60_000;
const NO_SAMPLES = [];

const fixed = (value, digits) => (value == null ? null : value.toFixed(digits));
const clock = (ms) => (ms == null ? null : new Date(ms).toLocaleTimeString());

function linkStatus({ online, connected, stale, rate, leaseError }) {
  if (online === null) return { live: false, tag: 'gray', label: 'Connecting' };
  if (!online) {
    return {
      live: false,
      tag: 'red',
      label: 'Reconnecting',
      detail: 'Cloud connection interrupted. Retrying automatically. Reload to renew your sign-in if needed.',
    };
  }
  if (leaseError && stale) {
    return { live: false, tag: 'red', label: 'Stream unavailable',
      detail: 'The broker could not deliver the live request. Check MQTT pairing and the board connection.' };
  }
  if (!connected) {
    return {
      live: false,
      tag: 'red',
      label: 'Board disconnected',
      detail: 'Waiting for the ESP32 to connect over Wi-Fi. For first use, open Board setup.',
    };
  }
  if (stale) {
    return {
      live: false,
      tag: 'red',
      label: 'Waiting for fresh data',
      detail: 'No reading captured in the last two seconds. Buzzer controls are paused.',
    };
  }
  return { live: true, tag: 'green', label: `Live · ${rate} Hz` };
}

function gpsCard(live, gps) {
  const fix = gps?.fix ? gps : null;
  return {
    tag: !live
      ? OFFLINE_TAG
      : !gps
        ? { type: 'red', text: 'No reading' }
        : fix
          ? { type: 'green', text: 'Position fix' }
          : gps.sats_in_view
            ? { type: 'blue', text: `Searching · ${gps.sats_in_view} visible` }
            : { type: 'warm-gray', text: 'No satellites visible' },
    stats: [
      ['Satellites used', gps?.sats],
      ['Satellites visible', gps?.sats_in_view],
      ['Strongest signal', gps?.best_snr_db ? `${gps.best_snr_db} dB` : null],
      ['UTC time', gps?.utc ? gps.utc.replace('T', ' ').replace('Z', '') : null],
      ['Speed', fix && `${fix.speed_kmh.toFixed(1)} km/h`],
      ['Latitude', fix && `${fix.lat.toFixed(6)}°`],
      ['Longitude', fix && `${fix.lon.toFixed(6)}°`],
      ['Altitude', fix && `${fix.alt_m.toFixed(1)} m`],
    ],
  };
}

function rawAxesStats(mpu) {
  return [
    ...AXES.map((axis, i) => [`Acceleration ${axis}`, mpu && `${mpu.accel_g[i].toFixed(2)} g`]),
    ...AXES.map((axis, i) => [`Rotation ${axis}`, mpu && `${mpu.gyro_dps[i].toFixed(1)} °/s`]),
  ];
}

function buttonCard(live, pressed, { presses, lastPressAt }) {
  return {
    tag: !live ? OFFLINE_TAG : pressed ? { type: 'green', text: 'Pressed' } : { type: 'cool-gray', text: 'Released' },
    stats: [
      ['State', live ? (pressed ? 'Pressed' : 'Released') : null],
      ['Presses since page opened', presses],
      ['Last press', clock(lastPressAt)],
    ],
  };
}

export default function App() {
  const [theme, setTheme] = useState(() => localStorage.getItem('theme') ?? 'g100');
  useEffect(() => localStorage.setItem('theme', theme), [theme]);
  const [rangeMs, setRangeMs] = useState(() => Number(localStorage.getItem('rangeMs')) || DEFAULT_RANGE_MS);
  useEffect(() => localStorage.setItem('rangeMs', rangeMs), [rangeMs]);
  const range = RANGES.find((r) => r.ms === rangeMs) ?? RANGES.find((r) => r.ms === DEFAULT_RANGE_MS);
  const bucketMs = range.ms > DEFAULT_RANGE_MS ? range.ms / MAX_CHART_POINTS : 0;
  const { tail, samples, link, button, network } = useSensorStream(range.ms, range.refreshMs);

  const dark = theme === 'g100';
  const status = linkStatus(link);
  const recent = status.live ? tail : NO_SAMPLES;
  const sample = recent.at(-1) ?? null;

  return (
    <>
      <Theme theme="g100">
        <Header aria-label="ESP32 Sensor Reader">
          <HeaderName href="#" prefix="ESP32">
            Sensor Reader
          </HeaderName>
          <HeaderGlobalBar>
            <div className="header-status">
              <Tag type={status.tag} size="md">
                {status.label}
              </Tag>
            </div>
            <HeaderGlobalAction
              aria-label={dark ? 'Switch to light theme' : 'Switch to dark theme'}
              tooltipAlignment="end"
              onClick={() => setTheme(dark ? 'g10' : 'g100')}
            >
              {dark ? <Light size={20} /> : <Asleep size={20} />}
            </HeaderGlobalAction>
          </HeaderGlobalBar>
        </Header>
      </Theme>

      <Theme theme={theme} className="page">
        <main className="page__content">
          <Grid className="dashboard">
            <Column sm={4} md={8} lg={16}>
              <div className="page__header">
                <div>
                  <h1 className="page__title">Live sensor data</h1>
                  <p className="page__subtitle">
                    ESP32 DevKit V1 · MQTT · Cloudflare
                  </p>
                </div>
                <Dropdown
                  id="chart-range"
                  className="page__range"
                  titleText="Chart time range"
                  label="Chart time range"
                  items={RANGES}
                  itemToString={(item) => item?.label ?? ''}
                  selectedItem={range}
                  onChange={({ selectedItem }) => setRangeMs(selectedItem.ms)}
                />
              </div>
              {status.detail && (
                <InlineNotification
                  kind="error"
                  lowContrast
                  hideCloseButton
                  title={status.label}
                  subtitle={status.detail}
                />
              )}
            </Column>

            <Column sm={4} md={4} lg={4}>
              <KpiTile
                label="Temperature"
                icon={Temperature}
                value={fixed(sample?.dht22?.temp_c, 1)}
                unit="°C"
                caption="DHT22 · GPIO 4"
                live={status.live}
              />
            </Column>
            <Column sm={4} md={4} lg={4}>
              <KpiTile
                label="Humidity"
                icon={RainDrop}
                value={fixed(sample?.dht22?.humidity_pct, 1)}
                unit="%"
                caption="DHT22 · GPIO 4"
                live={status.live}
              />
            </Column>
            <Column sm={4} md={4} lg={4}>
              <KpiTile
                label="Total acceleration"
                icon={Activity}
                value={fixed(magnitude(sample?.mpu6050?.accel_g), 2)}
                unit="g"
                caption="MPU6050 · I²C GPIO 21/22"
                live={status.live}
              />
            </Column>
            <Column sm={4} md={4} lg={4}>
              <KpiTile
                label="Total rotation rate"
                icon={Rotate}
                value={fixed(magnitude(sample?.mpu6050?.gyro_dps), 1)}
                unit="°/s"
                caption="MPU6050 · I²C GPIO 21/22"
                live={status.live}
              />
            </Column>

            <Column sm={4} md={8} lg={16}>
              <BoardControls sample={sample} network={status.live ? network : null} broker={link.broker} />
            </Column>

            <Column sm={4} md={8} lg={6}>
              <GMeter samples={recent} />
            </Column>
            <Column sm={4} md={8} lg={10}>
              <div className="stack">
                <Tile className="chart-tile">
                  <TimeSeriesChart
                    title="Peak acceleration"
                    threshold={sample?.shake_threshold_g}
                    axisTitle="Acceleration (g)"
                    samples={samples}
                    bucketMs={bucketMs}
                    series={ACCEL_SERIES}
                    scale={samples.some((s) => s.mpu6050?.peak_g > 3.5) ? HIGH_ACCEL_SCALE : ACCEL_SCALE}
                    theme={theme}
                    height={240}
                  />
                </Tile>
                <Tile className="chart-tile">
                  <TimeSeriesChart
                    title="Total rotation rate"
                    axisTitle="Rotation rate (°/s)"
                    samples={samples}
                    bucketMs={bucketMs}
                    series={GYRO_SERIES}
                    scale={GYRO_SCALE}
                    theme={theme}
                    height={240}
                  />
                </Tile>
              </div>
            </Column>

            <Column sm={4} md={8} lg={8}>
              <Tile className="chart-tile">
                <TimeSeriesChart
                  title="Temperature"
                  axisTitle="Temperature (°C)"
                  samples={samples}
                  bucketMs={bucketMs}
                  series={TEMPERATURE_SERIES}
                  scale={TEMPERATURE_SCALE}
                  theme={theme}
                />
              </Tile>
            </Column>
            <Column sm={4} md={8} lg={8}>
              <Tile className="chart-tile">
                <TimeSeriesChart
                  title="Humidity"
                  axisTitle="Relative humidity (%)"
                  samples={samples}
                  bucketMs={bucketMs}
                  series={HUMIDITY_SERIES}
                  scale={HUMIDITY_SCALE}
                  theme={theme}
                />
              </Tile>
            </Column>

            <Column sm={4} md={8} lg={6}>
              <StatCard title="GPS" caption="NEO-6M · UART GPIO 16/17" {...gpsCard(status.live, sample?.gps)} />
            </Column>
            <Column sm={4} md={4} lg={6}>
              <StatCard
                title="Motion sensor axes"
                caption="MPU6050 · raw values in the sensor's own X/Y/Z"
                stats={rawAxesStats(sample?.mpu6050)}
              />
            </Column>
            <Column sm={4} md={4} lg={4}>
              <StatCard
                title="Button"
                caption="GPIO 25"
                {...buttonCard(status.live, sample?.button_pressed, button)}
              />
            </Column>
          </Grid>
        </main>
      </Theme>
    </>
  );
}

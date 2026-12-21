import { useEffect, useMemo, useState } from 'react';
import { Button, Tile } from '@carbon/react';

const SCALE_STEP_G = 0.5;
const RINGS = [1, 2, 3, 4, 5];
const RADIUS = 130;
const PADDING = 10;
const RING_SPACING = RADIUS / RINGS.length;
const VIEW = RADIUS + PADDING;

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const normalize = (v) => v.map((c) => c / Math.hypot(...v));
const fixed = (value, digits) => (value == null ? '—' : value.toFixed(digits));

function levelFrame(up) {
  const size = up.map((c) => Math.abs(c));
  const seed = [0, 0, 0];
  seed[size.indexOf(Math.min(...size))] = 1;
  const right = normalize(seed.map((c, i) => c - dot(seed, up) * up[i]));
  return { up, right, forward: cross(up, right) };
}

export default function GMeter({ samples, ready }) {
  const [level, setLevel] = useState(() => JSON.parse(localStorage.getItem('level') ?? 'null'));
  const [peak, setPeak] = useState(0);

  const readings = useMemo(() => samples.filter((s) => s.mpu6050).map((s) => s.mpu6050.accel_g), [samples]);
  const current = readings.at(-1);
  const total = current ? Math.hypot(...current) : null;
  const intervalPeak = samples.at(-1)?.mpu6050?.peak_g ?? total;

  const captureLevel = () => {
    const mean = [0, 1, 2].map((i) => readings.reduce((sum, a) => sum + a[i], 0) / readings.length);
    const next = normalize(mean);
    localStorage.setItem('level', JSON.stringify(next));
    setLevel(next);
  };

  useEffect(() => {
    if (ready && !level && readings.length) captureLevel();
  }, [ready, level, readings]);

  useEffect(() => {
    if (intervalPeak != null) setPeak((p) => Math.max(p, intervalPeak));
  }, [intervalPeak]);

  const frame = useMemo(() => level && levelFrame(level), [level]);
  const offsets = frame ? readings.map((a) => [dot(a, frame.right), -dot(a, frame.forward)]) : [];
  // Fit the full trail so the dial only zooms back in once a spike has faded.
  const trailPeak = Math.max(SCALE_STEP_G, ...offsets.map(([x, y]) => Math.hypot(x, y)));
  const maxG = Math.ceil(trailPeak / SCALE_STEP_G) * SCALE_STEP_G;
  const pxPerG = RADIUS / maxG;
  const trail = offsets.map(([x, y]) => [x * pxPerG, y * pxPerG]);
  const here = trail.at(-1);
  const vertical = frame && current ? dot(current, frame.up) : null;
  const sideways = offsets.length ? Math.hypot(...offsets.at(-1)) : null;
  const tilt = vertical == null || !total ? null : (Math.acos(Math.max(-1, Math.min(1, vertical / total))) * 180) / Math.PI;

  return (
    <Tile className="card gmeter">
      <div>
        <h2 className="card__title">G-force meter</h2>
        <p className="card__caption">MPU6050 · sideways force relative to the level position</p>
      </div>

      <svg
        className="gmeter__dial"
        viewBox={`${-VIEW} ${-VIEW} ${2 * VIEW} ${2 * VIEW}`}
        role="img"
        aria-label={`Sideways force ${fixed(sideways, 2)} g, tilt ${fixed(tilt, 0)} degrees, outer ring ${maxG} g`}
      >
        <circle r={RADIUS} className="gmeter__face" />
        {RINGS.map((ring) => (
          <circle key={ring} r={ring * RING_SPACING} className="gmeter__ring" />
        ))}
        <line x1={-RADIUS} x2={RADIUS} className="gmeter__ring" />
        <line y1={-RADIUS} y2={RADIUS} className="gmeter__ring" />
        <text y={-RADIUS} textAnchor="middle" dy="0.35em" className="gmeter__label">
          {maxG} g
        </text>
        {trail.slice(1).map(([x, y], i) => (
          <line key={i} x1={trail[i][0]} y1={trail[i][1]} x2={x} y2={y} className="gmeter__trail" opacity={(i + 1) / trail.length} />
        ))}
        {here && <circle cx={here[0]} cy={here[1]} r={7} className="gmeter__dot" />}
      </svg>

      <dl className="stats">
        {[
          ['Total', `${fixed(total, 2)} g`],
          ['Peak', `${fixed(peak, 2)} g`],
          ['Sideways', `${fixed(sideways, 2)} g`],
          ['Tilt from level', `${fixed(tilt, 0)}°`],
        ].map(([label, value]) => (
          <div className="stats__item" key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>

      <div className="gmeter__actions">
        <Button kind="tertiary" size="sm" disabled={!ready || !readings.length} onClick={captureLevel}>
          Set level
        </Button>
        <Button kind="ghost" size="sm" onClick={() => setPeak(total ?? 0)}>
          Reset peak
        </Button>
      </div>
    </Tile>
  );
}

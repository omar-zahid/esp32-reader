import { memo, useMemo, useRef } from 'react';
import { LineChart } from '@carbon/charts-react';

const timeFormat = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
const formatTime = (date) => timeFormat.format(date);

const tidy = (value) => Number(value.toFixed(6));

function niceStep(rough) {
  const power = 10 ** Math.floor(Math.log10(rough));
  const fraction = rough / power;
  return (fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 5 ? 5 : 10) * power;
}

function autoWindow(min, max, { minSpan, limits = [-Infinity, Infinity] }) {
  const padding = (max - min) * 0.1;
  let low = min - padding;
  let high = max + padding;
  if (high - low < minSpan) {
    const middle = (low + high) / 2;
    low = middle - minSpan / 2;
    high = middle + minSpan / 2;
  }
  const tick = niceStep((high - low) / 8);
  low = Math.max(limits[0], tidy(Math.floor(low / tick) * tick));
  high = Math.min(limits[1], tidy(Math.ceil(high / tick) * tick));
  return { domain: [low, high], tick };
}

function toPoints(samples, series, bucketMs) {
  const points = [];
  const add = (group, sample, value) => points.push({ group, date: new Date(sample.t), value });
  if (!bucketMs) {
    for (const sample of samples) {
      for (const { group, value } of series) {
        const v = value(sample);
        if (v != null) add(group, sample, v);
      }
    }
    return points;
  }
  for (let start = 0, end = 0; start < samples.length; start = end) {
    const bucket = Math.floor(samples[start].t / bucketMs);
    while (end < samples.length && Math.floor(samples[end].t / bucketMs) === bucket) end++;
    for (const { group, value } of series) {
      let low = -1;
      let high = -1;
      for (let i = start; i < end; i++) {
        const v = value(samples[i]);
        if (v == null) continue;
        if (low < 0 || v < value(samples[low])) low = i;
        if (high < 0 || v > value(samples[high])) high = i;
      }
      if (low < 0) continue;
      for (const i of low === high ? [low] : [Math.min(low, high), Math.max(low, high)]) {
        add(group, samples[i], value(samples[i]));
      }
    }
  }
  return points;
}

function TimeSeriesChart({ title, samples, series, axisTitle, scale, theme, threshold, bucketMs = 0, height = 320 }) {
  const data = useMemo(() => {
    const points = toPoints(samples, series, bucketMs);
    // Carbon 1.27 calculates NaN for a native threshold on this time axis.
    if (threshold != null && points.length > 1) {
      for (const { date } of [points[0], points.at(-1)]) {
        points.push({ group: 'Shake alarm', date, value: threshold });
      }
    }
    return points;
  }, [samples, series, bucketMs, threshold]);

  const windowRef = useRef(null);
  const { domain, tick } = useMemo(() => {
    if (scale.domain) return scale;
    if (!data.length) return windowRef.current ?? autoWindow(0, 0, scale);
    let min = Infinity;
    let max = -Infinity;
    for (const { value } of data) {
      min = Math.min(min, value);
      max = Math.max(max, value);
    }
    const next = autoWindow(min, max, scale);
    const current = windowRef.current;
    const fits = current && min >= current.domain[0] && max <= current.domain[1];
    const tooWide = current && current.domain[1] - current.domain[0] > 2 * (next.domain[1] - next.domain[0]);
    if (!fits || tooWide) windowRef.current = next;
    return windowRef.current;
  }, [data, scale]);

  const loading = data.length === 0;
  const options = useMemo(() => {
    const tickCount = Math.round((domain[1] - domain[0]) / tick);
    const tickValues = Array.from({ length: tickCount + 1 }, (_, i) => tidy(domain[0] + i * tick));
    return {
      title,
      axes: {
        bottom: { mapsTo: 'date', scaleType: 'time', ticks: { number: 6, rotation: 'never', formatter: formatTime } },
        left: {
          mapsTo: 'value', scaleType: 'linear', title: axisTitle, domain, includeZero: false, ticks: { values: tickValues },
        },
      },
      height: `${height}px`,
      ...(threshold != null && { color: { scale: { 'Shake alarm': theme === 'g100' ? '#ff8389' : '#da1e28' } } }),
      theme,
      animations: false,
      points: { enabled: false },
      toolbar: { enabled: false },
      legend: { enabled: series.length > 1 },
      timeScale: { addSpaceOnEdges: 0 },
      data: { loading },
    };
  }, [title, axisTitle, domain, tick, theme, height, series, loading, threshold]);

  return <LineChart data={data} options={options} />;
}

export default memo(TimeSeriesChart);

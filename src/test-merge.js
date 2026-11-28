/**
 * Unit test for mergeTimeseries: hourly averages (interval=1d) fill the gap
 * before the 10 minute readings (interval=1h), but only for complete hours
 * that end before the 10 minute data starts, and never the trailing
 * partial-hour "now" point.
 */

import assert from 'node:assert/strict';
import { mergeTimeseries } from './fetch-aqi.js';

const hourly = [
  { time: '2026-11-28T06:00:00.000Z', aqi: '40' },
  { time: '2026-11-28T07:00:00.000Z', aqi: '41' },
  { time: '2026-11-28T08:00:00.000Z', aqi: '42' }, // 08:00-09:00 ends exactly where the 10 min data starts: kept
  { time: '2026-11-28T09:00:00.000Z', aqi: '43' }, // overlaps the 10 min data: dropped
  { time: '2026-11-28T09:34:12.345Z', aqi: '44' } // the partial-hour "now" point: dropped
];
const detailed = [
  { time: '2026-11-28T09:10:00.000Z', aqi: '50' },
  { time: '2026-11-28T09:00:00.000Z', aqi: '49' }, // out of order on purpose
  { time: '2026-11-28T09:20:00.000Z', aqi: '51' }
];

const merged = mergeTimeseries(hourly, detailed);
assert.deepEqual(merged.map(p => p.time), [
  '2026-11-28T06:00:00.000Z',
  '2026-11-28T07:00:00.000Z',
  '2026-11-28T08:00:00.000Z',
  '2026-11-28T09:00:00.000Z',
  '2026-11-28T09:10:00.000Z',
  '2026-11-28T09:20:00.000Z'
]);
assert.deepEqual(merged.map(p => p.aqi), ['40', '41', '42', '49', '50', '51']);

// No 10 minute data (e.g. that request failed): all complete hours are kept,
// the partial "now" point is still dropped.
assert.deepEqual(mergeTimeseries(hourly, []).map(p => p.time), hourly.slice(0, 4).map(p => p.time));

// No hourly data: the 10 minute readings pass through, sorted.
assert.deepEqual(mergeTimeseries([], detailed).map(p => p.aqi), ['49', '50', '51']);

// Rows without a time are ignored.
assert.deepEqual(mergeTimeseries([{ aqi: '1' }], [{ aqi: '2' }]), []);

console.log('OK: mergeTimeseries cases passed');

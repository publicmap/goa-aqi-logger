// Offline checks for the expected-range baseline (src/summary.js) and the
// alert conditions built on it (src/alert.js).
import assert from 'node:assert/strict';
import { buildSummary, classify, evaluate, istHour } from './summary.js';
import { buildAlert } from './alert.js';

const HOUR = 3600000;
const DAY = 24 * HOUR;
// 2026-11-15 21:30 IST
const ref = Date.parse('2026-11-15T16:00:00.000Z');
assert.equal(istHour(ref), 21);

// 30 days of one station, pm25 at 21:xx IST = 40 + day index (40..69),
// every other hour fixed at 20. A second, quiet station always reads 10.
const rows = [];
for (let d = 1; d <= 30; d++) {
  for (let h = 0; h < 24; h++) {
    const t = ref - d * DAY + (h - 21) * HOUR;
    const busy = istHour(t) === 21 ? 40 + d - 1 : 20;
    rows.push({ time: new Date(t).toISOString(), device_id: 'A', pm25: String(busy), pm10: '50', aqi: '80' });
    rows.push({ time: new Date(t).toISOString(), device_id: 'B', pm25: '10', pm10: '', aqi: '30' });
  }
}
// last 24h for A: pm25 70 every hour -> above the NAAQS 60 norm
for (let h = 1; h <= 23; h++) {
  rows.push({ time: new Date(ref - h * HOUR + 60000).toISOString(), device_id: 'A', pm25: '70', pm10: '50', aqi: '80' });
}

const summary = buildSummary(rows, ref, new Set(['A', 'B']));
const [low, , high] = summary.stations.A.profile.pm25[21];
assert.ok(low > 40 && low < 45, `p10 ~42.9, got ${low}`);
assert.ok(high > 64 && high < 68, `p90 ~66.1, got ${high}`);
assert.equal(summary.stations.B.profile.pm10, undefined, 'blank pm10 gives no profile, not zeros');
assert.ok(summary.stations.A.avg24h.pm25 > 60);

// classification compares at display precision
const p = { pm25: Array(24).fill([44.1, 60, 79.9]) };
assert.equal(classify(79.95, p, 'pm25', ref), 'normal'); // shows as 80 vs 44–80
assert.equal(classify(81, p, 'pm25', ref), 'above');
assert.equal(classify(43, p, 'pm25', ref), 'below');
assert.equal(classify('', p, 'pm25', ref), null);
assert.equal(classify(50, p, 'pm10', ref), null);

const geojson = (aPm25) => ({
  metadata: { timestamp: new Date(ref).toISOString() },
  features: [
    { properties: { device_id: 'A', online: true, time: new Date(ref).toISOString(), aqi: 80, pm25: aPm25, pm10: 50 } },
    { properties: { device_id: 'B', online: true, time: new Date(ref).toISOString(), aqi: 30, pm25: 10, pm10: null } },
    { properties: { device_id: 'C', online: false, time: '2025-01-01T00:00:00Z', aqi: 400, pm25: 300 } },
  ],
});

const ev = evaluate(geojson(90), summary);
assert.deepEqual(ev.stations.find((s) => s.props.device_id === 'A').above, ['pm25']);
assert.deepEqual(ev.stations.find((s) => s.props.device_id === 'A').naaqs, ['pm25']);
assert.equal(ev.stations.length, 2, 'offline stations are ignored');

const alert = buildAlert(geojson(90), new Map([['A', 'Alpha']]), summary);
assert.match(alert.title, /worse than usual/);
assert.match(alert.message, /Alpha: PM2\.5 90 \(usual 43–66\)/);
assert.match(alert.message, /Above NAAQS[^]*Alpha: PM2\.5 6\d\n/);

// without summary.json only the AQI>150 rule applies
assert.equal(buildAlert(geojson(90), new Map(), null), null);

console.log('summary/alert tests passed');

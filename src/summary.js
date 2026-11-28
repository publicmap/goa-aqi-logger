// Builds output/summary.json: the reference data behind the dashboard's air
// quality readout, the expected-range bands on its charts, and the ntfy
// alerts in alert.js.
//
// For each station (and for Goa as a whole) it records:
//   - profile: for every IST hour of the day, the expected range of that
//     hour's average over the last BASELINE_DAYS days. Each day contributes
//     one value per hour (the mean of its ~10-minute readings in that hour),
//     and the range is the P_LOW..P_HIGH percentile of those daily values.
//   - avg24h: the trailing 24-hour average of PM2.5 / PM10 / AQI, compared
//     against the NAAQS 24-hour time-weighted average norms.
//
// Run after `npm start` (it reads the CSVs and the GeoJSON snapshot):
//   node src/summary.js

import { readFile, writeFile, readdir } from 'node:fs/promises';

export const BASELINE_DAYS = 30;
export const P_LOW = 10;
export const P_HIGH = 90;
// Minimum days of data an hour needs before its expected range is trusted.
export const MIN_BASELINE_DAYS = 5;
// NAAQS 24-hour time-weighted average norms (µg/m³).
export const NAAQS_24H = { pm10: 100, pm25: 60 };
// CPCB requires 16 of 24 hours for a valid 24-hour average, but the hourly
// GitHub Actions cron often lands only every few hours, leaving gaps in the
// CSVs. So any 6 hours with data count, and the coverage is reported
// alongside (avg24h.hours) for the dashboard to show.
export const MIN_HOURS_FOR_24H = 6;
// Fields given an expected range. Temperature and humidity get one too
// (for the charts), but are never flagged as good or bad.
export const PROFILE_FIELDS = ['aqi', 'pm25', 'pm10', 'pm1', 'co', 'co2', 'no2', 'o3', 'so2', 'temp', 'hum'];
// Fields where "above the expected range" means worse air.
export const POLLUTANT_FIELDS = ['aqi', 'pm25', 'pm10', 'pm1', 'co', 'co2', 'no2', 'o3', 'so2'];
// Fields that send an ntfy alert when above the expected range. Kept to the
// headline measures so the gas sensors' noise doesn't page anyone.
export const ALERT_FIELDS = ['aqi', 'pm25', 'pm10'];
export const AVG24H_FIELDS = ['aqi', 'pm25', 'pm10'];
// Decimal places a value is compared at, so a reading shown as "80" is never
// called above a range shown as "44–80". Matches how alerts and the
// dashboard's readout round each field.
export const CLASSIFY_DECIMALS = { aqi: 0, pm25: 0, pm10: 0, pm1: 0, co: 0, co2: 0, no2: 1, o3: 1, so2: 1, temp: 1, hum: 0 };

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const CSV_DIR = 'output/csv';
const GEOJSON_PATH = 'output/geojson/aqi-latest.geojson';
const SUMMARY_PATH = 'output/summary.json';

export function istHour(timeMs) {
  return new Date(timeMs + IST_OFFSET_MS).getUTCHours();
}

function istDay(timeMs) {
  return new Date(timeMs + IST_OFFSET_MS).toISOString().slice(0, 10);
}

function percentile(sorted, p) {
  const idx = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(idx), hi = Math.ceil(idx);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

const round = (v) => Math.round(v * 10) / 10;

export function toNumber(v) {
  if (v === '' || v === null || v === undefined || typeof v === 'boolean') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

// Hourly accumulator: day|hour -> {sum, count}, per field.
function createAccumulator() {
  return Object.fromEntries(PROFILE_FIELDS.map((f) => [f, new Map()]));
}

function accumulate(acc, timeMs, row) {
  const key = `${istDay(timeMs)}|${istHour(timeMs)}`;
  for (const field of PROFILE_FIELDS) {
    const v = toNumber(row[field]);
    if (v === null) continue;
    const bucket = acc[field].get(key);
    if (bucket) { bucket.sum += v; bucket.count += 1; }
    else acc[field].set(key, { sum: v, count: 1 });
  }
}

// -> { field: [ [low, mean, high] | null  x 24 ] }
function profileFromAccumulator(acc) {
  const profile = {};
  for (const field of PROFILE_FIELDS) {
    const byHour = Array.from({ length: 24 }, () => []);
    for (const [key, { sum, count }] of acc[field]) {
      byHour[Number(key.split('|')[1])].push(sum / count);
    }
    const hours = byHour.map((values) => {
      if (values.length < MIN_BASELINE_DAYS) return null;
      values.sort((a, b) => a - b);
      const mean = values.reduce((s, v) => s + v, 0) / values.length;
      return [round(percentile(values, P_LOW)), round(mean), round(percentile(values, P_HIGH))];
    });
    if (hours.some(Boolean)) profile[field] = hours;
  }
  return profile;
}

// Trailing 24h average per field, or null when fewer than
// MIN_HOURS_FOR_24H distinct hours have readings.
function trailingAverage(rows, refMs) {
  const out = {};
  for (const field of AVG24H_FIELDS) {
    let sum = 0, count = 0;
    const hours = new Set();
    for (const { timeMs, row } of rows) {
      if (timeMs <= refMs - DAY_MS || timeMs > refMs) continue;
      const v = toNumber(row[field]);
      if (v === null) continue;
      sum += v; count += 1;
      hours.add(Math.floor(timeMs / 3600000));
    }
    out[field] = count && hours.size >= MIN_HOURS_FOR_24H ? round(sum / count) : null;
    out.hours = Math.max(out.hours || 0, hours.size);
  }
  return out;
}

function parseSensorCsv(text) {
  const lines = text.split('\n').filter(Boolean);
  const header = lines.shift().split(',');
  return lines.map((line) => {
    const cols = line.split(',');
    return Object.fromEntries(header.map((h, i) => [h, cols[i]]));
  });
}

// rows: [{ time, device_id, ...fields }]; refMs: "now" for the window.
export function buildSummary(rows, refMs, onlineIds = null) {
  const startMs = refMs - BASELINE_DAYS * DAY_MS;
  const byDevice = new Map();
  const goaAcc = createAccumulator();
  for (const row of rows) {
    const timeMs = Date.parse(row.time);
    if (!Number.isFinite(timeMs) || timeMs < startMs || timeMs > refMs) continue;
    let entry = byDevice.get(row.device_id);
    if (!entry) { entry = { acc: createAccumulator(), rows: [] }; byDevice.set(row.device_id, entry); }
    accumulate(entry.acc, timeMs, row);
    entry.rows.push({ timeMs, row });
    // Goa-wide profile: pool every station's readings, so each day-hour
    // value is the network-wide mean for that hour.
    accumulate(goaAcc, timeMs, row);
  }

  const stations = {};
  for (const [deviceId, { acc, rows: deviceRows }] of byDevice) {
    stations[deviceId] = { profile: profileFromAccumulator(acc), avg24h: trailingAverage(deviceRows, refMs) };
  }

  // Goa 24h average: mean of the online stations' own 24h averages.
  const goaAvg = { hours: 0 };
  for (const field of AVG24H_FIELDS) {
    const vals = Object.entries(stations)
      .filter(([id]) => !onlineIds || onlineIds.has(id))
      .map(([, s]) => s.avg24h[field])
      .filter((v) => v !== null);
    goaAvg[field] = vals.length ? round(vals.reduce((s, v) => s + v, 0) / vals.length) : null;
  }
  goaAvg.hours = Math.max(0, ...Object.values(stations).map((s) => s.avg24h.hours));

  return {
    generatedAt: new Date().toISOString(),
    referenceTime: new Date(refMs).toISOString(),
    baselineDays: BASELINE_DAYS,
    percentiles: [P_LOW, P_HIGH],
    naaqs24h: NAAQS_24H,
    goa: { profile: profileFromAccumulator(goaAcc), avg24h: goaAvg },
    stations,
  };
}

// 'above' | 'below' | 'normal' | null (no baseline for this hour)
export function classify(value, profile, field, timeMs) {
  const v = toNumber(value);
  const range = profile?.[field]?.[istHour(timeMs)];
  if (v === null || !range) return null;
  const k = 10 ** (CLASSIFY_DECIMALS[field] ?? 1);
  const r = (x) => Math.round(x * k);
  if (r(v) > r(range[2])) return 'above';
  if (r(v) < r(range[0])) return 'below';
  return 'normal';
}

// Current status of the network, from the live snapshot + summary.json.
// The dashboard runs the same logic in the browser against live readings.
export function evaluate(geojson, summary) {
  const online = geojson.features.map((f) => f.properties).filter((p) => p.online);
  const refMs = Date.parse(geojson.metadata?.timestamp) || Date.now();
  const stations = online.map((p) => {
    const s = summary.stations[p.device_id] || { profile: {}, avg24h: {} };
    const timeMs = Date.parse(p.time) || refMs;
    const status = {};
    for (const field of PROFILE_FIELDS) status[field] = classify(p[field], s.profile, field, timeMs);
    const naaqs = Object.keys(NAAQS_24H).filter((f) => s.avg24h[f] != null && s.avg24h[f] > NAAQS_24H[f]);
    const above = ALERT_FIELDS.filter((f) => status[f] === 'above');
    return { props: p, profile: s.profile, avg24h: s.avg24h, status, naaqs, above, timeMs };
  });

  const goaCurrent = {};
  const goaStatus = {};
  for (const field of PROFILE_FIELDS) {
    const vals = online.map((p) => toNumber(p[field])).filter((v) => v !== null);
    goaCurrent[field] = vals.length ? vals.reduce((s, v) => s + v, 0) / vals.length : null;
    goaStatus[field] = classify(goaCurrent[field], summary.goa.profile, field, refMs);
  }
  return { refMs, stations, goa: { current: goaCurrent, status: goaStatus, avg24h: summary.goa.avg24h } };
}

async function main() {
  const geojson = JSON.parse(await readFile(GEOJSON_PATH, 'utf8'));
  const refMs = Date.parse(geojson.metadata?.timestamp) || Date.now();
  const onlineIds = new Set(geojson.features.filter((f) => f.properties.online).map((f) => f.properties.device_id));

  // Daily files are named by IST day; read the ones that can overlap the window.
  const firstDay = istDay(refMs - (BASELINE_DAYS + 1) * DAY_MS).replace(/-/g, '');
  const files = (await readdir(CSV_DIR))
    .filter((f) => /^aqi-\d{8}\.csv$/.test(f) && f.slice(4, 12) >= firstDay)
    .sort();
  const rows = [];
  for (const file of files) rows.push(...parseSensorCsv(await readFile(`${CSV_DIR}/${file}`, 'utf8')));

  const summary = buildSummary(rows, refMs, onlineIds);
  await writeFile(SUMMARY_PATH, JSON.stringify(summary));
  console.log(`Wrote ${SUMMARY_PATH}: ${Object.keys(summary.stations).length} stations from ${files.length} CSV file(s), ${rows.length} rows`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

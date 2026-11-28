// Sends an ntfy.sh push alert when any online station:
//   - reports AQI above the unhealthy threshold (150),
//   - has a 24-hour PM2.5 / PM10 average above the NAAQS norm (60 / 100), or
//   - reads AQI, PM2.5 or PM10 above its expected range for this time of day
//     (see src/summary.js).
// Reads the snapshot written by fetch-aqi.js and output/summary.json, so run
// it after `npm start` and `npm run summary`.
//
//   NTFY_TOPIC=goa-aqi node src/alert.js      # send if threshold exceeded
//   DRY_RUN=1 node src/alert.js               # print the message, don't send

import { readFile } from 'node:fs/promises';
import { parseCsv } from './csv.js';
import { evaluate, istHour, NAAQS_24H } from './summary.js';

const GEOJSON_PATH = 'output/geojson/aqi-latest.geojson';
const SUMMARY_PATH = 'output/summary.json';
const STATIONS_PATH = 'data/stations.csv';
const THRESHOLD = 150;
const NTFY_SERVER = process.env.NTFY_SERVER || 'https://ntfy.sh';
const NTFY_TOPIC = process.env.NTFY_TOPIC || 'goa-aqi';
const DRY_RUN = Boolean(process.env.DRY_RUN);

// EPA AQI categories, matching the breakpoints used on the dashboard.
const CATEGORIES = [
  { min: 301, label: 'Hazardous', priority: 5, tags: 'skull' },
  { min: 201, label: 'Very Unhealthy', priority: 5, tags: 'rotating_light' },
  { min: 151, label: 'Unhealthy', priority: 4, tags: 'warning' },
  { min: 101, label: 'Unhealthy for Sensitive Groups', priority: 3, tags: 'mask' },
  { min: 51, label: 'Moderate', priority: 3, tags: 'cloud' },
  { min: 0, label: 'Good', priority: 2, tags: 'white_check_mark' },
];

export function categoryFor(aqi) {
  return CATEGORIES.find((c) => aqi >= c.min);
}

function formatIST(iso) {
  return new Date(iso).toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  }) + ' IST';
}

const FIELD_LABELS = { aqi: 'AQI', pm25: 'PM2.5', pm10: 'PM10' };

function hourLabel(timeMs) {
  const h = istHour(timeMs);
  const fmt = (x) => `${((x + 11) % 12) + 1}${x < 12 ? 'am' : 'pm'}`;
  return `${fmt(h)}–${fmt((h + 1) % 24)}`;
}

// Returns null when no alert is needed, otherwise { title, message, category }.
// `summary` (output/summary.json) is optional; without it only the AQI>150
// check runs.
export function buildAlert(geojson, stationNames = new Map(), summary = null) {
  // Offline stations keep their last reading forever (some date back years),
  // so only live stations count toward the advisory.
  const readings = geojson.features
    .map((f) => f.properties)
    .filter((p) => p.online && typeof p.aqi === 'number' && Number.isFinite(p.aqi));
  const name = (id) => stationNames.get(id) || id;

  const unhealthy = readings.filter((p) => p.aqi > THRESHOLD).sort((a, b) => b.aqi - a.aqi);
  const evaluation = summary ? evaluate(geojson, summary) : null;
  const naaqs = evaluation ? evaluation.stations.filter((s) => s.naaqs.length) : [];
  const above = evaluation
    ? evaluation.stations.filter((s) => s.above.length).sort((a, b) => b.props.aqi - a.props.aqi)
    : [];
  if (!unhealthy.length && !naaqs.length && !above.length) return null;

  const maxAqi = Math.max(...readings.map((p) => p.aqi));
  const category = categoryFor(maxAqi);
  const timestamp = formatIST(geojson.metadata?.timestamp ?? Date.now());
  const n = readings.length;

  const lines = [];
  let title;
  if (unhealthy.length) {
    title = `Goa AQI: ${category.label}`;
    lines.push(
      `Goa AQI: ${category.label}. ${unhealthy.length}/${n} stations ` +
      `reporting unhealthy air quality (AQI>${THRESHOLD}) at ${timestamp}.`,
      '',
      ...unhealthy.map((p) => `• ${name(p.device_id)}: AQI ${Math.round(p.aqi)} (${categoryFor(p.aqi).label})`),
    );
  } else {
    title = 'Goa air quality worse than usual';
    const parts = [];
    if (above.length) parts.push(`${above.length}/${n} stations above their usual range for this time of day`);
    if (naaqs.length) parts.push(`${naaqs.length}/${n} above the 24h NAAQS norm`);
    lines.push(`${parts.join('; ')} at ${timestamp}.`);
  }

  if (naaqs.length) {
    lines.push('', `Above NAAQS 24h norm (PM2.5 ${NAAQS_24H.pm25}, PM10 ${NAAQS_24H.pm10} µg/m³):`);
    for (const s of naaqs) {
      lines.push(`• ${name(s.props.device_id)}: ` +
        s.naaqs.map((f) => `${FIELD_LABELS[f]} ${Math.round(s.avg24h[f])}`).join(', '));
    }
  }

  if (above.length) {
    lines.push('', `Above usual for ${hourLabel(evaluation.refMs)} IST (30-day range):`);
    for (const s of above) {
      const hour = istHour(s.timeMs);
      lines.push(`• ${name(s.props.device_id)}: ` + s.above.map((f) => {
        const [low, , high] = s.profile[f][hour];
        return `${FIELD_LABELS[f]} ${Math.round(s.props[f])} (usual ${Math.round(low)}–${Math.round(high)})`;
      }).join(', '));
    }
  }

  return {
    title,
    message: lines.join('\n'),
    // Exceeding the usual range alone isn't an emergency; only an unhealthy
    // reading earns the category's own (higher) priority.
    category: unhealthy.length ? category : { ...category, priority: 3, tags: 'chart_with_upwards_trend' },
  };
}

async function main() {
  const geojson = JSON.parse(await readFile(GEOJSON_PATH, 'utf8'));
  const stationNames = new Map();
  try {
    for (const row of parseCsv(await readFile(STATIONS_PATH, 'utf8'))) stationNames.set(row.device_id, row.name);
  } catch {
    console.warn(`${STATIONS_PATH} not found; using device ids.`);
  }
  let summary = null;
  try {
    summary = JSON.parse(await readFile(SUMMARY_PATH, 'utf8'));
  } catch {
    console.warn(`${SUMMARY_PATH} not found; only checking AQI > ${THRESHOLD}.`);
  }
  const alert = buildAlert(geojson, stationNames, summary);

  if (!alert) {
    console.log('No station unhealthy, above the NAAQS norm, or above its usual range; no alert sent.');
    return;
  }

  console.log(alert.title + '\n' + alert.message);
  if (DRY_RUN) {
    console.log('DRY_RUN set; not sending.');
    return;
  }

  const res = await fetch(`${NTFY_SERVER}/${NTFY_TOPIC}`, {
    method: 'POST',
    body: alert.message,
    headers: {
      Title: alert.title,
      Priority: String(alert.category.priority),
      Tags: alert.category.tags,
      Click: 'https://publicmap.github.io/goa-aqi-logger/',
    },
  });
  if (!res.ok) {
    throw new Error(`ntfy responded ${res.status}: ${await res.text()}`);
  }
  console.log(`Alert sent to ${NTFY_SERVER}/${NTFY_TOPIC}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

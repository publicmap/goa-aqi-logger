// Caches the OSM "Goa Mining Transport Route Network" relation as a small,
// display-ready GeoJSON at data/mining-routes.geojson, so the dashboard can
// show it by default without a ~1.2MB OSM API round trip on every page load.
//
//   npm run build:mining-routes
//
// Re-run whenever the relation is edited on OSM (or via the "Refresh mining
// routes" workflow). Ways are merged into continuous lines where they meet
// end to end, then simplified (Douglas-Peucker) to ~1px at zoom 14 and
// rounded to 5 decimals (~1m). Tags are dropped: the layer only draws lines.
import { writeFile } from 'node:fs/promises';

export const RELATION_ID = 21147086;
const OUT = new URL('../data/mining-routes.geojson', import.meta.url);
const MAX_BYTES = 1024 * 1024;
// One 256px-tile pixel at z14, in degrees of longitude.
const Z14_PIXEL_DEG = 360 / (256 * 2 ** 14);
const DECIMALS = 5;

// Joins ways that share an endpoint into longer chains, stopping at
// junctions (endpoints shared by 3+ ways) so the network topology is kept.
export function mergeWays(ways) {
  const ends = new Map(); // node id -> way indices touching it at an end
  ways.forEach((w, i) => {
    for (const n of [w[0], w[w.length - 1]]) {
      if (!ends.has(n)) ends.set(n, []);
      ends.get(n).push(i);
    }
  });
  const used = new Set();
  const nextWay = (node, self) => {
    const touching = ends.get(node);
    if (touching.length !== 2) return -1;
    const other = touching[0] === self ? touching[1] : touching[0];
    return used.has(other) ? -1 : other;
  };
  const chains = [];
  ways.forEach((w, i) => {
    if (used.has(i)) return;
    used.add(i);
    let chain = [...w];
    for (const forward of [true, false]) {
      let cur = i;
      for (;;) {
        const node = forward ? chain[chain.length - 1] : chain[0];
        const j = nextWay(node, cur);
        if (j < 0 || j === i) break;
        used.add(j);
        let seg = ways[j];
        if (forward) {
          if (seg[0] !== node) seg = [...seg].reverse();
          chain = chain.concat(seg.slice(1));
        } else {
          if (seg[seg.length - 1] !== node) seg = [...seg].reverse();
          chain = seg.slice(0, -1).concat(chain);
        }
        cur = j;
      }
    }
    chains.push(chain);
  });
  return chains;
}

// Douglas-Peucker on lon/lat, with longitude scaled by cos(lat) so the
// tolerance is roughly uniform in ground distance.
export function simplify(coords, tolerance) {
  if (coords.length <= 2) return coords;
  const k = Math.cos((coords[0][1] * Math.PI) / 180);
  const keep = new Uint8Array(coords.length);
  keep[0] = keep[coords.length - 1] = 1;
  const stack = [[0, coords.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    const ax = coords[a][0] * k, ay = coords[a][1];
    const dx = coords[b][0] * k - ax, dy = coords[b][1] - ay;
    const len2 = dx * dx + dy * dy;
    let maxD = -1, idx = -1;
    for (let i = a + 1; i < b; i++) {
      const px = coords[i][0] * k - ax, py = coords[i][1] - ay;
      const t = len2 ? Math.max(0, Math.min(1, (px * dx + py * dy) / len2)) : 0;
      const ex = px - t * dx, ey = py - t * dy;
      const d = ex * ex + ey * ey;
      if (d > maxD) { maxD = d; idx = i; }
    }
    if (maxD > tolerance * tolerance) {
      keep[idx] = 1;
      stack.push([a, idx], [idx, b]);
    }
  }
  return coords.filter((_, i) => keep[i]);
}

const round = (v) => Number(v.toFixed(DECIMALS));

export function buildGeoJson(osm, tolerance = Z14_PIXEL_DEG) {
  const nodes = new Map();
  const ways = [];
  let relation;
  for (const el of osm.elements) {
    if (el.type === 'node') nodes.set(el.id, [el.lon, el.lat]);
    else if (el.type === 'way') ways.push(el.nodes);
    else if (el.type === 'relation' && el.id === RELATION_ID) relation = el;
  }
  const features = mergeWays(ways.filter((w) => w.length >= 2))
    .map((chain) => chain.map((n) => nodes.get(n)).filter(Boolean))
    .map((coords) => simplify(coords, tolerance).map(([x, y]) => [round(x), round(y)]))
    .filter((coords) => coords.length >= 2)
    .map((coordinates) => ({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates } }));
  return {
    type: 'FeatureCollection',
    name: relation?.tags?.name ?? 'Goa Mining Transport Route Network',
    source: `https://www.openstreetmap.org/relation/${RELATION_ID}`,
    license: '© OpenStreetMap contributors, ODbL',
    features,
  };
}

async function main() {
  const res = await fetch(`https://api.openstreetmap.org/api/0.6/relation/${RELATION_ID}/full.json`, {
    headers: { 'User-Agent': 'goa-aqi-logger (mining routes cache)' },
  });
  if (!res.ok) throw new Error(`OSM API ${res.status}`);
  const osm = await res.json();
  let tolerance = Z14_PIXEL_DEG;
  let json;
  // Coarsen the tolerance only if the z14 result is over the size budget.
  for (;;) {
    json = JSON.stringify(buildGeoJson(osm, tolerance));
    if (Buffer.byteLength(json) <= MAX_BYTES) break;
    tolerance *= 1.5;
  }
  await writeFile(OUT, json + '\n');
  const vertices = JSON.parse(json).features.reduce((s, f) => s + f.geometry.coordinates.length, 0);
  console.log(`Wrote ${OUT.pathname}: ${JSON.parse(json).features.length} lines, ${vertices} vertices, ` +
    `${(Buffer.byteLength(json) / 1024).toFixed(0)} KB (tolerance ${(tolerance / Z14_PIXEL_DEG).toFixed(2)} z14 px)`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => { console.error(err); process.exit(1); });
}

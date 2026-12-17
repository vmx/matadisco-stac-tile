// Renders a Matadisco record (cx.vmx.matadisco) that points to a STAC item.
//
// A tile has no network access, so the host does the fetching and hands
// everything over with the data protocol (https://dasl.ing/tp-data.html), as
// one payload at startup (a tile shows one record; another is another tile):
//
//   {
//     record:  { resource, publishedAt, preview?, tags?, … },  // the record's value
//     uri?:    'at://did:…/cx.vmx.matadisco/…',              // where the record lives
//     item?:   { type: 'Feature', stac_version, … },         // the STAC item at `resource`
//     preview?: Blob,                                        // the bytes at `preview.url`
//     error?:  'why the host could not get the item',
//   }
//
// Everything in the payload is untrusted: it is only ever put in the page as
// text, and only http(s) URLs become links.

import * as world from './world.js';

const card = document.getElementById('card');
const SVG_NS = 'http://www.w3.org/2000/svg';

// Properties worth showing up front, in this order, when the item has them.
const KEY_PROPERTIES = [
  ['datetime', 'Acquired', formatDate],
  ['start_datetime', 'Start', formatDate],
  ['end_datetime', 'End', formatDate],
  ['platform', 'Platform'],
  ['constellation', 'Constellation'],
  ['instruments', 'Instruments', (v) => Array.isArray(v) ? v.join(', ') : String(v)],
  ['eo:cloud_cover', 'Cloud cover', null, cloudCover],
  ['gsd', 'GSD', (v) => `${v} m`],
  ['grid:code', 'Grid'],
  ['proj:epsg', 'EPSG', (v) => String(v)],
  ['proj:code', 'Projection'],
  ['view:sun_elevation', 'Sun elevation', (v) => `${round(v, 1)}°`],
  ['view:off_nadir', 'Off nadir', (v) => `${round(v, 1)}°`],
  ['s2:processing_baseline', 'Processing baseline'],
  ['license', 'License'],
];

function el (name, attrs = {}, ...children) {
  const node = document.createElement(name);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') node.className = v;
    else node.setAttribute(k, v);
  }
  for (const child of children) {
    if (child == null || child === false) continue;
    node.append(child instanceof Node ? child : String(child));
  }
  return node;
}

function svgEl (name, attrs = {}) {
  const node = document.createElementNS(SVG_NS, name);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  return node;
}

function safeUrl (value) {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
  } catch {
    return null;
  }
}

function link (href, text) {
  const url = safeUrl(href);
  if (!url) return document.createTextNode(text ?? String(href ?? ''));
  return el('a', { href: url, target: '_blank', rel: 'noopener' }, text ?? url);
}

function round (n, digits = 0) {
  const f = 10 ** digits;
  return Math.round(Number(n) * f) / f;
}

function formatDate (value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' }) + ' UTC';
}

function formatValue (value) {
  if (value == null) return '';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function cloudCover (value) {
  const pct = Math.max(0, Math.min(100, Number(value)));
  if (!Number.isFinite(pct)) return document.createTextNode(String(value));
  const bar = el('span', { class: 'cloud-bar', title: `${round(pct, 1)}%` }, el('span'));
  bar.firstChild.style.width = `${pct}%`;
  return el('span', {}, `${round(pct, 1)}%`, bar);
}

function isStacItem (item) {
  return item && typeof item === 'object' && item.type === 'Feature' &&
    item.properties && typeof item.properties === 'object';
}

// Thumbnail: a Blob from the host, drawn on a canvas, since the tile's CSP
// lets images load only from the tile itself.
async function renderPreview (blob, caption) {
  if (!(blob instanceof Blob) || !blob.type.startsWith('image/')) return null;
  let bitmap;
  try {
    bitmap = await createImageBitmap(blob);
  } catch {
    return null;
  }
  const canvas = el('canvas', { role: 'img', 'aria-label': caption });
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  canvas.style.aspectRatio = `${bitmap.width} / ${bitmap.height}`;
  canvas.getContext('2d').drawImage(bitmap, 0, 0);
  bitmap.close();
  return el('figure', {}, canvas, el('figcaption', {}, caption));
}

// The rings of a GeoJSON Polygon or MultiPolygon, or the bbox as a ring.
function footprintRings (item) {
  const g = item.geometry;
  const valid = (ring) => Array.isArray(ring) && ring.every((p) => Array.isArray(p) &&
    Number.isFinite(p[0]) && Number.isFinite(p[1]));
  if (g?.type === 'Polygon' && Array.isArray(g.coordinates)) return g.coordinates.filter(valid);
  if (g?.type === 'MultiPolygon' && Array.isArray(g.coordinates)) {
    return g.coordinates.flatMap((poly) => Array.isArray(poly) ? poly.filter(valid) : []);
  }
  const b = item.bbox;
  if (Array.isArray(b) && b.length >= 4 && b.every(Number.isFinite)) {
    const [w, s, e, n] = b.length === 6 ? [b[0], b[1], b[3], b[4]] : b;
    return [[[w, s], [e, s], [e, n], [w, n], [w, s]]];
  }
  return [];
}

// Equal Earth (Šavrič, Patterson, Jenny 2018), scaled as the world map in
// world.js is: the equator spans x = -180…180, and y grows southwards.
const EE = { A1: 1.340264, A2: -0.081106, A3: 0.000893, A4: 0.003796 };
const EE_SCALE = 180 / (2 * Math.sqrt(3) * Math.PI / (3 * EE.A1));
const MAP = { x: -180, y: -87.6091, width: 360, height: 175.218 };

function project (lon, lat) {
  const { A1, A2, A3, A4 } = EE;
  const theta = Math.asin(Math.sqrt(3) / 2 * Math.sin(lat * Math.PI / 180));
  const t2 = theta * theta;
  const t6 = t2 * t2 * t2;
  const x = 2 * Math.sqrt(3) * (lon * Math.PI / 180) * Math.cos(theta) /
    (3 * (9 * A4 * t6 * t2 + 7 * A3 * t6 + 3 * A2 * t2 + A1));
  const y = theta * (A1 + A2 * t2 + A3 * t6 + A4 * t6 * t2);
  return [x * EE_SCALE, -y * EE_SCALE];
}

// The latitude whose parallel is at y (parallels are straight in Equal Earth).
function latitudeAt (y) {
  let [lo, hi] = [-90, 90];
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    if (project(0, mid)[1] > y) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
}

function pathFrom (points) {
  return 'M' + points.map(([x, y]) => `${round(x, 4)},${round(y, 4)}`).join('L');
}

function graticuleStep (size) {
  if (size >= 120) return 30;
  if (size >= 60) return 15;
  if (size >= 30) return 10;
  return 5;
}

// Footprint: the geometry on the Equal Earth world map of world.js, zoomed
// to show where it is, with parallels and meridians for scale.
function renderFootprint (item) {
  const rings = footprintRings(item);
  if (rings.length === 0) return null;
  const pts = rings.flat();
  let [w, s, e, n] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [x, y] of pts) {
    w = Math.min(w, x); e = Math.max(e, x);
    s = Math.min(s, y); n = Math.max(n, y);
  }
  const projected = rings.map((ring) => ring.map(([lon, lat]) => project(lon, lat)));
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [x, y] of projected.flat()) {
    x0 = Math.min(x0, x); x1 = Math.max(x1, x);
    y0 = Math.min(y0, y); y1 = Math.max(y1, y);
  }

  // A square view around the footprint: six times its size, from a region
  // (24 units, some 2,500 km) up to the height of the whole map.
  const extent = Math.max(x1 - x0, y1 - y0);
  const size = Math.min(Math.max(extent * 6, 24), MAP.height);
  const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);
  const vx = clamp((x0 + x1) / 2 - size / 2, MAP.x, MAP.x + MAP.width - size);
  const vy = clamp((y0 + y1) / 2 - size / 2, MAP.y, MAP.y + MAP.height - size);

  const svg = svgEl('svg', { viewBox: `${vx} ${vy} ${size} ${size}`, role: 'img', 'aria-label': 'Footprint on a world map' });
  const clip = svgEl('clipPath', { id: 'world-clip' });
  clip.append(svgEl('path', { d: world.outline }));
  svg.append(clip, svgEl('path', { class: 'ocean', d: world.outline }));

  const map = svgEl('g', { 'clip-path': 'url(#world-clip)' });
  for (const d of world.land) map.append(svgEl('path', { class: 'land', d }));
  for (const d of world.lakes) map.append(svgEl('path', { class: 'lake', d }));
  for (const d of world.rivers) map.append(svgEl('path', { class: 'river', d, 'vector-effect': 'non-scaling-stroke' }));

  // Parallels and meridians, and their degrees along the left and bottom edges.
  const step = graticuleStep(size);
  const fontSize = size * 0.045;
  const labels = svgEl('g', { 'font-size': fontSize });
  const label = (x, y, text) => {
    const t = svgEl('text', { x, y });
    t.textContent = `${text}°`;
    labels.append(t);
  };
  for (let lat = -90 + step; lat < 90; lat += step) {
    const line = [];
    for (let lon = -180; lon <= 180; lon += 2) line.push(project(lon, lat));
    map.append(svgEl('path', { class: 'graticule', d: pathFrom(line), 'vector-effect': 'non-scaling-stroke' }));
    const y = line[0][1];
    if (y > vy + fontSize && y < vy + size - fontSize * 1.5) label(vx + fontSize * 0.3, y - fontSize * 0.3, lat);
  }
  const bottomLat = latitudeAt(vy + size);
  for (let lon = -180; lon <= 180; lon += step) {
    const line = [];
    for (let lat = -90; lat <= 90; lat += 1) line.push(project(lon, lat));
    map.append(svgEl('path', { class: 'graticule', d: pathFrom(line), 'vector-effect': 'non-scaling-stroke' }));
    const x = project(lon, bottomLat)[0];
    if (x > vx + fontSize * 2 && x < vx + size - fontSize * 2) label(x + fontSize * 0.3, vy + size - fontSize * 0.4, lon);
  }
  svg.append(map);

  const d = projected.map((ring) => pathFrom(ring) + 'Z').join('');
  svg.append(svgEl('path', { class: 'footprint', d, 'fill-rule': 'evenodd', 'vector-effect': 'non-scaling-stroke' }));
  // A footprint a few pixels across gets a ring, to be found at a glance.
  if (extent < size * 0.08) {
    svg.append(svgEl('circle', {
      class: 'marker', cx: (x0 + x1) / 2, cy: (y0 + y1) / 2, r: size * 0.07, 'vector-effect': 'non-scaling-stroke',
    }));
  }
  svg.append(labels);

  const caption = `${round(s, 3)}°, ${round(w, 3)}° → ${round(n, 3)}°, ${round(e, 3)}°`;
  return el('figure', {}, svg, el('figcaption', {}, caption));
}

function renderProperties (props) {
  const dl = el('dl', { class: 'props' });
  for (const [key, label, format, render] of KEY_PROPERTIES) {
    if (props[key] == null || props[key] === '') continue;
    const value = render ? render(props[key]) : (format ?? formatValue)(props[key]);
    dl.append(el('dt', {}, label), el('dd', {}, value));
  }
  return dl.childElementCount ? dl : null;
}

function renderAssets (assets) {
  if (!assets || typeof assets !== 'object') return null;
  const entries = Object.entries(assets).filter(([, a]) => a && typeof a === 'object' && safeUrl(a.href));
  if (entries.length === 0) return null;
  // The usual ones first: what people look at, then data, then the rest.
  const rank = (a) => {
    const roles = Array.isArray(a.roles) ? a.roles : [];
    if (roles.includes('visual') || roles.includes('overview')) return 0;
    if (roles.includes('thumbnail')) return 1;
    if (roles.includes('data')) return 2;
    return 3;
  };
  entries.sort(([ka, a], [kb, b]) => rank(a) - rank(b) || ka.localeCompare(kb));
  const shortType = (t) => typeof t === 'string'
    ? t.replace(/^image\/tiff; application=geotiff; profile=cloud-optimized$/, 'COG').split(';')[0]
    : '';
  const ul = el('ul', { class: 'assets' });
  for (const [key, asset] of entries) {
    const title = typeof asset.title === 'string' && asset.title ? asset.title : key;
    ul.append(el('li', {}, link(asset.href, title), el('span', { class: 'type' }, shortType(asset.type))));
  }
  const details = el('details', {}, el('summary', {}, `Assets (${entries.length})`), ul);
  return details;
}

function renderAllProperties (props) {
  const keys = Object.keys(props).sort();
  if (keys.length === 0) return null;
  const dl = el('dl', { class: 'props' });
  for (const key of keys) dl.append(el('dt', {}, key), el('dd', {}, formatValue(props[key])));
  return el('details', {}, el('summary', {}, `All properties (${keys.length})`), dl);
}

function renderTags (tags) {
  if (!Array.isArray(tags) || tags.length === 0) return null;
  return el('ul', { class: 'tags' }, ...tags.filter((t) => typeof t === 'string').map((t) => el('li', {}, t)));
}

function renderFooter (record, uri) {
  return el('footer', {},
    el('p', {}, 'Metadata: ', link(record.resource)),
    record.publishedAt ? el('p', {}, `Published ${formatDate(record.publishedAt)}`) : null,
    typeof uri === 'string' ? el('p', {}, `Record: ${uri}`) : null,
  );
}

async function render (payload) {
  if (!payload || typeof payload !== 'object' || !payload.record || typeof payload.record !== 'object') {
    card.replaceChildren(el('p', { class: 'status error' }, 'The host sent no Matadisco record.'));
    return;
  }
  const { record, uri, item, preview, error } = payload;
  const parts = [];

  if (isStacItem(item)) {
    const props = item.properties;
    const title = typeof props.title === 'string' && props.title ? props.title : (item.id ?? 'STAC item');
    parts.push(el('header', {},
      el('h1', {}, String(title)),
      el('p', { class: 'sub' }, [item.collection, item.stac_version && `STAC ${item.stac_version}`].filter(Boolean).join(' · ')),
    ));

    const visuals = (await Promise.all([
      renderPreview(preview, 'Preview'),
      Promise.resolve(renderFootprint(item)),
    ])).filter(Boolean);
    if (visuals.length) parts.push(el('div', { class: 'visuals' }, ...visuals));

    if (typeof props.description === 'string') parts.push(el('p', { class: 'preview-text' }, props.description));
    parts.push(renderProperties(props), renderAssets(item.assets), renderAllProperties(props));
  } else {
    // No STAC item: show what the record itself carries.
    parts.push(el('header', {}, el('h1', {}, 'Matadisco record')));
    if (error) parts.push(el('p', { class: 'status error' }, String(error)));
    const visual = await renderPreview(preview, 'Preview');
    if (visual) parts.push(el('div', { class: 'visuals' }, visual));
    if (typeof record.preview?.data === 'string') parts.push(el('p', { class: 'preview-text' }, record.preview.data));
  }

  parts.push(renderTags(record.tags), renderFooter(record, uri));
  card.replaceChildren(...parts.filter(Boolean));
}

function showError (message) {
  card.replaceChildren(el('p', { class: 'status error' }, message));
}

let data;
try {
  data = await import('/.well-known/web-tiles/data.js');
} catch (err) {
  showError(`No data protocol in this runtime: ${err.message}`);
}

if (data) {
  // listen() never resolves when the host does not speak tp-data.
  const timer = setTimeout(() => showError('The host sent no record.'), 15000);
  const payload = await data.listen();
  clearTimeout(timer);
  try {
    await render(payload);
  } catch (err) {
    showError(`Could not render the record: ${err.message}`);
  }
}

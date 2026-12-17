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

function niceStep (span) {
  const raw = span / 3;
  const mag = 10 ** Math.floor(Math.log10(raw));
  return [1, 2, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? raw;
}

// Footprint: the geometry projected equirectangularly (scaled by the cosine
// of its latitude so it is not stretched), with a graticule for scale.
function renderFootprint (item) {
  const rings = footprintRings(item);
  if (rings.length === 0) return null;
  const pts = rings.flat();
  let [w, s, e, n] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [x, y] of pts) {
    w = Math.min(w, x); e = Math.max(e, x);
    s = Math.min(s, y); n = Math.max(n, y);
  }
  const k = Math.cos(((s + n) / 2) * Math.PI / 180) || 1;
  const size = 200;
  const pad = 26;
  const spanX = Math.max((e - w) * k, 1e-6);
  const spanY = Math.max(n - s, 1e-6);
  const scale = (size - 2 * pad) / Math.max(spanX, spanY);
  const offX = (size - spanX * scale) / 2;
  const offY = (size - spanY * scale) / 2;
  const px = (lon) => offX + (lon - w) * k * scale;
  const py = (lat) => size - offY - (lat - s) * scale;

  const svg = svgEl('svg', { viewBox: `0 0 ${size} ${size}`, role: 'img', 'aria-label': 'Footprint' });

  // Graticule, over the whole visible area.
  const lonMin = w - offX / (k * scale);
  const lonMax = w + (size - offX) / (k * scale);
  const latMin = s - offY / scale;
  const latMax = s + (size - offY) / scale;
  const step = niceStep(Math.max(lonMax - lonMin, latMax - latMin));
  const digits = Math.max(0, -Math.floor(Math.log10(step)));
  for (let lon = Math.ceil(lonMin / step) * step; lon <= lonMax; lon += step) {
    const x = px(lon);
    svg.append(svgEl('line', { class: 'graticule', x1: x, y1: 0, x2: x, y2: size }));
    const t = svgEl('text', { x: x + 2, y: size - 3 });
    t.textContent = `${round(lon, digits)}°`;
    svg.append(t);
  }
  for (let lat = Math.ceil(latMin / step) * step; lat <= latMax; lat += step) {
    const y = py(lat);
    svg.append(svgEl('line', { class: 'graticule', x1: 0, y1: y, x2: size, y2: y }));
    const t = svgEl('text', { x: 2, y: y - 2 });
    t.textContent = `${round(lat, digits)}°`;
    svg.append(t);
  }

  const d = rings.map((ring) => 'M' + ring.map(([x, y]) => `${round(px(x), 2)},${round(py(y), 2)}`).join('L') + 'Z').join('');
  svg.append(svgEl('path', { class: 'footprint', d, 'fill-rule': 'evenodd' }));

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

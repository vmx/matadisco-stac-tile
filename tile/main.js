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

// The polygons of a GeoJSON Polygon or MultiPolygon, or of the bbox, each an
// outer ring and its holes. A polygon whose outer ring is broken is left out;
// so are broken holes. A bbox across the antimeridian (west > east) is split
// in two at it, as GeoJSON splits geometries.
function footprintPolygons (item) {
  const g = item.geometry;
  const valid = (ring) => Array.isArray(ring) && ring.length >= 4 && ring.every((p) =>
    Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]));
  const polygon = (rings) => Array.isArray(rings) && valid(rings[0])
    ? [[rings[0], ...rings.slice(1).filter(valid)]]
    : [];
  if (g?.type === 'Polygon') return polygon(g.coordinates);
  if (g?.type === 'MultiPolygon' && Array.isArray(g.coordinates)) return g.coordinates.flatMap(polygon);
  const b = item.bbox;
  if (Array.isArray(b) && b.length >= 4 && b.every(Number.isFinite)) {
    const [w, s, e, n] = b.length === 6 ? [b[0], b[1], b[3], b[4]] : b;
    const box = (w, e) => [[[w, s], [e, s], [e, n], [w, n], [w, s]]];
    return w > e ? [box(w, 180), box(-180, e)] : [box(w, e)];
  }
  return [];
}

// How far east to move each polygon (0° or 360°) so that a footprint split at
// the antimeridian is in one piece: the widest gap between the polygons'
// longitudes is the one the footprint does not cover. A polygon as wide as a
// hemisphere is not one of a split, so it moves nothing.
function antimeridianShifts (polygons) {
  const spans = polygons.map((rings) => {
    const lons = rings[0].map(([lon]) => lon);
    return [Math.min(...lons), Math.max(...lons)];
  });
  const none = polygons.map(() => 0);
  if (spans.some(([w, e]) => e - w >= 180)) return none;
  const sorted = [...spans].sort((a, b) => a[0] - b[0]);
  let reach = sorted[0][1];
  let gap = sorted[0][0] + 360 - Math.max(...spans.map(([, e]) => e)); // across ±180°
  let cut = null;
  for (const [w, e] of sorted.slice(1)) {
    if (w - reach > gap) { gap = w - reach; cut = reach; }
    reach = Math.max(reach, e);
  }
  return cut === null ? none : spans.map(([, e]) => e <= cut ? 360 : 0);
}

// Equal Earth (Šavrič, Patterson, Jenny 2018), scaled as the world map in
// world.svg is: the equator spans x = -180…180, and y grows southwards.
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

// The map's paths, by id, from world.svg: they take their fill and stroke
// from the <use> that shows them, so the tile's CSS styles them.
const WORLD_SVG = 'world.svg';
const REDUCED_MOTION = window.matchMedia('(prefers-reduced-motion: reduce)');

// The edge of the map: the meridians at -180° and 180°.
function outlinePath () {
  const edge = [];
  for (let lat = -90; lat <= 90; lat += 1) edge.push(project(180, lat));
  for (let lat = 90; lat >= -90; lat -= 1) edge.push(project(-180, lat));
  return pathFrom(edge) + 'Z';
}

function graticuleStep (height) {
  if (height >= 90) return 30;
  if (height >= 45) return 15;
  if (height >= 20) return 10;
  return 5;
}

function use (cls, id) {
  return svgEl('use', { class: cls, href: `${WORLD_SVG}#${id}` });
}

// Footprint: the geometry on the Equal Earth world map of world.svg. It starts
// with the whole world, where a ring shows where the footprint is; the ring
// zooms in to it, and a button back out.
function renderFootprint (item) {
  const polygons = footprintPolygons(item);
  if (polygons.length === 0) return null;
  const rings = polygons.flat();
  // Where and how big the footprint is comes from it in one piece; the map
  // draws it as it is, on both sides of the antimeridian if it is split.
  const shifts = antimeridianShifts(polygons);
  const whole = polygons.flatMap((poly, i) => poly.flatMap((ring) =>
    ring.map(([lon, lat]) => [lon + shifts[i], lat])));
  let [w, s, e, n] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [x, y] of whole) {
    w = Math.min(w, x); e = Math.max(e, x);
    s = Math.min(s, y); n = Math.max(n, y);
  }
  if (e > 180) e -= 360;
  const projected = rings.map((ring) => ring.map(([lon, lat]) => project(lon, lat)));
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [x, y] of whole.map(([lon, lat]) => project(lon, lat))) {
    x0 = Math.min(x0, x); x1 = Math.max(x1, x);
    y0 = Math.min(y0, y); y1 = Math.max(y1, y);
  }
  const center = [(x0 + x1) / 2, (y0 + y1) / 2];
  // Past the eastern edge, the centre is a whole turn (twice the edge) back.
  const edge = project(180, latitudeAt(center[1]))[0];
  if (center[0] > edge) center[0] -= 2 * edge;
  const extent = Math.max(x1 - x0, y1 - y0);

  // Views are 2:1, as the panel is. The world, and around the footprint:
  // five times its size, from a region (some 1,300 km high) up to the world.
  const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);
  const worldView = { x: MAP.x, y: MAP.y, w: MAP.width, h: MAP.height };
  let h = clamp(extent * 5, 12, MAP.height);
  let wv = Math.min(h * 2, MAP.width);
  h = wv / 2;
  const zoomedView = {
    x: clamp(center[0] - wv / 2, MAP.x, MAP.x + MAP.width - wv),
    y: clamp(center[1] - h / 2, MAP.y, MAP.y + MAP.height - h),
    w: wv,
    h,
  };

  const outline = outlinePath();
  const svg = svgEl('svg', { role: 'img', 'aria-label': 'Footprint on a world map' });
  const clip = svgEl('clipPath', { id: 'world-clip' });
  clip.append(svgEl('path', { d: outline }));
  const map = svgEl('g', { 'clip-path': 'url(#world-clip)' });
  const grid = svgEl('g', { class: 'grid' });
  map.append(use('land', 'land'), use('lake', 'lakes'), use('river', 'rivers'), grid);
  const footprint = svgEl('path', {
    class: 'footprint', d: projected.map((ring) => pathFrom(ring) + 'Z').join(''),
    'fill-rule': 'evenodd', 'vector-effect': 'non-scaling-stroke',
  });
  // The ring, and around it a larger circle that takes no paint, for a finger.
  const marker = svgEl('g', { class: 'marker', tabindex: '0', role: 'button', 'aria-label': 'Zoom to the footprint' });
  const markerTitle = svgEl('title');
  markerTitle.textContent = 'Zoom to the footprint';
  const ring = svgEl('circle', { class: 'ring', cx: center[0], cy: center[1], 'vector-effect': 'non-scaling-stroke' });
  const hit = svgEl('circle', { class: 'hit', cx: center[0], cy: center[1] });
  marker.append(markerTitle, hit, ring);
  const labels = svgEl('g', { class: 'labels' });
  svg.append(clip, svgEl('path', { class: 'ocean', d: outline }), map, footprint, marker, labels);

  const worldButton = el('button', { type: 'button', class: 'map-button', hidden: '' }, 'World');
  const figure = el('figure', { class: 'map' }, svg, worldButton,
    el('figcaption', {}, `${round(s, 3)}°, ${round(w, 3)}° → ${round(n, 3)}°, ${round(e, 3)}°`));

  let view = worldView;
  let zoomed = false;

  // Screen pixels per map unit in a view: what keeps the ring, its target and
  // the labels the same size on a phone as on a desktop. (The view box meets
  // the panel, so the smaller of the two scales is the one in force.)
  function pixels (v) {
    const box = svg.getBoundingClientRect();
    return box.width ? Math.min(box.width / v.w, box.height / v.h) : 300 / v.w;
  }

  // What depends on the view but not on each frame: parallels, meridians and
  // their degrees, along the left and bottom edges when zoomed in.
  function drawGrid () {
    const step = graticuleStep(view.h);
    const fontSize = 11 / pixels(view);
    const lines = [];
    labels.replaceChildren();
    labels.setAttribute('font-size', fontSize);
    const label = (x, y, text) => {
      const t = svgEl('text', { x, y });
      t.textContent = `${text}°`;
      labels.append(t);
    };
    for (let lat = -90 + step; lat < 90; lat += step) {
      const line = [];
      for (let lon = -180; lon <= 180; lon += 2) line.push(project(lon, lat));
      lines.push(pathFrom(line));
      const y = line[0][1];
      if (zoomed && y > view.y + fontSize && y < view.y + view.h - fontSize * 1.5) {
        label(view.x + fontSize * 0.3, y - fontSize * 0.3, lat);
      }
    }
    const bottomLat = latitudeAt(view.y + view.h);
    for (let lon = -180 + step; lon < 180; lon += step) {
      const line = [];
      for (let lat = -90; lat <= 90; lat += 1) line.push(project(lon, lat));
      lines.push(pathFrom(line));
      const x = project(lon, bottomLat)[0];
      if (zoomed && x > view.x + fontSize * 2 && x < view.x + view.w - fontSize * 2) {
        label(x + fontSize * 0.3, view.y + view.h - fontSize * 0.4, lon);
      }
    }
    grid.replaceChildren(svgEl('path', { class: 'graticule', d: lines.join(''), 'vector-effect': 'non-scaling-stroke' }));
  }

  // What follows each frame: the view box, and the ring, which keeps its size
  // on the screen. Zoomed in, a footprint big enough to see needs no ring.
  function place (v) {
    svg.setAttribute('viewBox', `${v.x} ${v.y} ${v.w} ${v.h}`);
    const px = pixels(v);
    ring.setAttribute('r', 14 / px);
    hit.setAttribute('r', 24 / px);
  }

  function finish () {
    const focused = document.activeElement === marker;
    place(view);
    marker.classList.toggle('hidden', zoomed && extent >= view.h * 0.1);
    marker.classList.toggle('active', !zoomed);
    worldButton.hidden = !zoomed;
    // The marker hides when zoomed in; the way back out takes its focus.
    if (focused && marker.classList.contains('hidden')) worldButton.focus();
    drawGrid();
  }

  let animation = 0;
  function goTo (target, zoom) {
    const from = view;
    view = target;
    zoomed = zoom;
    // Shown at once on the way out, so that it can take the focus.
    if (!zoom) marker.classList.remove('hidden');
    cancelAnimationFrame(animation);
    animation = 0;
    labels.replaceChildren();
    if (REDUCED_MOTION.matches) return finish();
    // Interpolated on a log scale for the size, so the zoom feels even.
    const start = performance.now();
    const ms = 600;
    const step = (now) => {
      const t = Math.min((now - start) / ms, 1);
      const k = t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2;
      const hh = Math.exp(Math.log(from.h) + (Math.log(target.h) - Math.log(from.h)) * k);
      const f = (from.h - hh) / (from.h - target.h || 1);
      const cx = from.x + from.w / 2 + (target.x + target.w / 2 - from.x - from.w / 2) * f;
      const cy = from.y + from.h / 2 + (target.y + target.h / 2 - from.y - from.h / 2) * f;
      const ww = hh * (from.w / from.h + (target.w / target.h - from.w / from.h) * f);
      place({ x: cx - ww / 2, y: cy - hh / 2, w: ww, h: hh });
      if (t < 1) animation = requestAnimationFrame(step);
      else { animation = 0; finish(); }
    };
    animation = requestAnimationFrame(step);
  }

  const zoomIn = () => { if (!zoomed) goTo(zoomedView, true); };
  marker.addEventListener('click', zoomIn);
  marker.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); zoomIn(); }
  });
  worldButton.addEventListener('click', () => {
    goTo(worldView, false);
    marker.focus();
  });

  // A new width (a phone turned, a window resized) changes the scale.
  let lastWidth = 0;
  new ResizeObserver(([entry]) => {
    const width = Math.round(entry.contentRect.width);
    if (width === lastWidth || animation) return;
    lastWidth = width;
    finish();
  }).observe(svg);

  finish();
  return figure;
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

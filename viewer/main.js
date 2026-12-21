import { TileMothership } from '@dasl/tile-loader'
import { CARTileLoader } from '@dasl/tile-loader/car'
import { tileData } from '@dasl/tile-loader/data'
import { tileSize } from '@dasl/tile-loader/size'
import { tileLinks, linkPrompt } from '@dasl/tile-loader/link'

// The CAR loader takes absolute URLs only.
const TILE_URL = new URL('/matadisco-stac.tile', location.href).href
// What "Load sample" loads: a Sentinel-2 L2A item from Earth Search.
const SAMPLE_URI = 'at://did:plc:otu6ccrwycke33kl3h4yjhwn/cx.vmx.matadisco/3n4viwytmkzl5'

const status = document.getElementById('status')
const container = document.getElementById('tile')
const form = document.getElementById('load')

const tiles = new TileMothership({ loadDomain: 'http://load.localhost:8080' })
tiles.init()
tiles.addLoader(new CARTileLoader())

// Resolves an at:// URI of a cx.vmx.matadisco record to its value.
async function fetchAtRecord (uri) {
  const m = uri.match(/^at:\/\/([^/]+)\/([^/]+)\/([^/]+)$/)
  if (!m) throw new Error(`Not an at:// record URI: ${uri}`)
  const [, did, collection, rkey] = m
  const doc = did.startsWith('did:web:')
    ? await getJson(didWebUrl(did))
    : await getJson(`https://plc.directory/${did}`)
  const services = Array.isArray(doc?.service) ? doc.service : []
  const pds = services.find((s) => typeof s?.id === 'string' && s.id.endsWith('#atproto_pds'))?.serviceEndpoint
  if (typeof pds !== 'string' || !pds) throw new Error(`No PDS for ${did}`)
  const params = new URLSearchParams({ repo: did, collection, rkey })
  const { value } = await getJson(`${pds.replace(/\/+$/, '')}/xrpc/com.atproto.repo.getRecord?${params}`)
  return value
}

// Where a did:web document lives: colons separate the path, and a port's
// colon is percent-encoded (did:web:localhost%3A3000).
function didWebUrl (did) {
  const [host, ...path] = did.slice('did:web:'.length).split(':')
  const origin = `https://${decodeURIComponent(host)}`
  return path.length
    ? `${origin}/${path.map(decodeURIComponent).join('/')}/did.json`
    : `${origin}/.well-known/did.json`
}

async function getJson (url) {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} for ${url}`)
  return res.json()
}

// Everything the tile needs, since it cannot fetch anything itself.
async function buildPayload (recordUri) {
  const record = await fetchAtRecord(recordUri)
  const payload = { record, uri: recordUri }

  const fetchItem = (async () => {
    try {
      const item = await getJson(record.resource)
      if (item?.type === 'Feature' && item.stac_version) payload.item = item
      else payload.error = 'The resource is not a STAC item.'
    } catch (err) {
      payload.error = err instanceof SyntaxError
        ? 'The resource is not a STAC item (it is not JSON).'
        : `Could not fetch the STAC item: ${err.message}`
    }
  })()

  const fetchPreview = (async () => {
    if (!record.preview?.url || !String(record.preview.mimeType).startsWith('image/')) return
    try {
      const res = await fetch(record.preview.url)
      if (res.ok) payload.preview = await res.blob()
    } catch (err) {
      console.warn('Could not fetch the preview', err)
    }
  })()

  await Promise.all([fetchItem, fetchPreview])
  return payload
}

let current
// Counts the loads, so that one a newer load has overtaken shows nothing.
let latest = 0

async function closeTile (tile) {
  try {
    await tile?.close()
  } catch (err) {
    console.warn('Could not close the tile', err)
  }
}

async function show (recordUri) {
  const id = ++latest
  status.textContent = 'Loading…'
  const previous = current
  current = undefined
  container.replaceChildren()
  let tile
  try {
    await closeTile(previous)

    // Settled, not all: the tile may load even when the payload fails, and
    // then it must be closed.
    const [loaded, built] = await Promise.allSettled([tiles.loadTile(TILE_URL), buildPayload(recordUri)])
    if (loaded.status === 'fulfilled') tile = loaded.value
    if (id !== latest) return closeTile(tile)
    if (loaded.status === 'rejected') throw loaded.reason
    if (!tile) throw new Error(`No loader could load ${TILE_URL}`)
    if (built.status === 'rejected') throw built.reason
    const payload = built.value
    current = tile

    const data = tileData(tile)
    data.onReady(() => data.send(payload))

    const frame = tile.renderContent()
    container.append(frame)
    tileSize(tile, frame, { limits: { maxHeight: 2000 } })
    tileLinks(tile, { frame, open: linkPrompt(document.body) })
    status.textContent = recordUri
  } catch (err) {
    // A tile shown already is closed by the next load.
    if (tile !== current) await closeTile(tile)
    if (id !== latest) return
    console.error(err)
    status.textContent = `Error: ${err.message}`
  }
}

form.addEventListener('submit', (ev) => {
  ev.preventDefault()
  const uri = form.record.value.trim()
  if (!uri) return
  const url = new URL(location.href)
  url.searchParams.set('record', uri)
  history.replaceState(null, '', url)
  show(uri)
})

form.sample.addEventListener('click', () => {
  form.record.value = SAMPLE_URI
  form.requestSubmit()
})

// Only a record named in the page's address loads by itself.
const initial = new URLSearchParams(location.search).get('record')?.trim()
if (initial) {
  form.record.value = initial
  show(initial)
} else {
  status.textContent = 'Enter the at:// URI of a Matadisco record, or load the sample.'
}

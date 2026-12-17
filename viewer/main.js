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
    ? await getJson(`https://${did.slice(8)}/.well-known/did.json`)
    : await getJson(`https://plc.directory/${did}`)
  const pds = doc.service?.find((s) => s.id.endsWith('#atproto_pds'))?.serviceEndpoint
  if (!pds) throw new Error(`No PDS for ${did}`)
  const params = new URLSearchParams({ repo: did, collection, rkey })
  const { value } = await getJson(`${pds}/xrpc/com.atproto.repo.getRecord?${params}`)
  return value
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

async function show (recordUri) {
  status.textContent = 'Loading…'
  try {
    await current?.close()
    container.replaceChildren()

    const [tile, payload] = await Promise.all([tiles.loadTile(TILE_URL), buildPayload(recordUri)])
    if (!tile) throw new Error(`No loader could load ${TILE_URL}`)
    current = tile

    const data = tileData(tile)
    data.onReady(() => data.send(payload))

    const frame = tile.renderContent()
    container.append(frame)
    tileSize(tile, frame, { limits: { maxHeight: 2000 } })
    tileLinks(tile, { frame, open: linkPrompt(document.body) })
    status.textContent = recordUri
  } catch (err) {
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

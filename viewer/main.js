import { TileMothership } from '@dasl/tile-loader'
import { CARTileLoader }  from '@dasl/tile-loader/car'

const tiles = new TileMothership({ loadDomain: 'http://load.localhost:8080' })
tiles.init()
tiles.addLoader(new CARTileLoader())

//const tile = await tiles.loadTile('http://localhost:5173/hello.tile')
const tile = await tiles.loadTile('/hello.tile')
console.log(tile)

// sandboxed iframe
document.body.append(tile.renderContent())
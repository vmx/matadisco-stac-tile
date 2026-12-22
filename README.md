Matadisco STAC tile
===================

This is a [Web Tile] that renders a [Matadisco] record which points to a
[STAC] item: its preview image, its footprint on a world map, its key
properties and its assets.

A tile cannot fetch anything itself. The page that hosts it fetches the
record, the STAC item and the preview, and sends them to the tile through the
[tp-data] protocol. The viewer in this repository is such a host.


Running locally
---------------

Install the dependencies:

    npm install

Bundle the tile into `matadisco-stac.tile`:

    npm run build

Start the tile loading server, which gives every tile an origin of its own:

    npm run tile-server

And in another terminal the viewer:

    npm run dev

You can now access the viewer at

    http://localhost:5173/viewer/

Enter the at:// URI of a Matadisco record, or load the sample. A record named
in the address, as `?record=at://…`, loads by itself.


Publishing
----------

The tile is published to [ATProto] as an `ing.dasl.masl` record with [atile]:

    npx atile login <handle>
    npx atile publish --stable-id ./tile


World map
---------

The world map is "[Blank world map with rivers Equal Earth projection.svg]" by
Justinkunimune (CC0, from Natural Earth data). `scripts/world-map.mjs` turns it
into `tile/world.svg`.


License
-------

This project is licensed under either of

 - Apache License, Version 2.0, ([LICENSE-APACHE] or https://www.apache.org/licenses/LICENSE-2.0)
 - MIT license ([LICENSE-MIT] or https://opensource.org/licenses/MIT)

at your option.

[Web Tile]: https://dasl.ing/tiles.html
[Matadisco]: https://github.com/vmx/matadisco-viewer
[STAC]: https://stacspec.org/
[tp-data]: https://dasl.ing/tp-data.html
[ATProto]: https://atproto.com/
[atile]: https://www.npmjs.com/package/@dasl/atile
[Blank world map with rivers Equal Earth projection.svg]: https://commons.wikimedia.org/wiki/File:Blank_world_map_with_rivers_Equal_Earth_projection.svg
[LICENSE-APACHE]: ./LICENSE-APACHE
[LICENSE-MIT]: ./LICENSE-MIT

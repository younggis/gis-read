# gis-read

[中文](./read.md) | English

`gis-read` is a TypeScript GIS parser and converter available as both a CLI and a Node.js library. It normalizes supported GIS inputs into GeoJSON-style features, then writes common interchange formats such as GeoJSON, KML, GPX, ESRI JSON, CSV/WKT, Shapefile, and MapInfo MIF.

## Features

- Parse Shapefile, MapInfo TAB, GeoJSON, KML, KMZ, GPX, TopoJSON, CZML, CSV/WKT, ESRI JSON, MapInfo MIF, GeoPackage, FlatGeobuf, GML, and MongoDB collections.
- Convert supported inputs to GeoJSON, KML, KMZ (read-only), GPX, ESRI JSON, CSV/WKT, Shapefile, MapInfo MIF, GeoPackage, FlatGeobuf, GML, or MongoDB. MapInfo TAB writing is available when GDAL `ogr2ogr` is installed.
- Stream large GeoJSON files to GeoJSON/KML/GPX without loading the whole file into memory.
- Generate standard XYZ Mapbox Vector Tile (`.pbf`) directories from supported vector inputs.
- Clip GeoTIFF rasters by bounding box and/or polygon mask, with optional band selection.
- Import vector files into PostgreSQL/PostGIS (with a plain-PostgreSQL text fallback), SQL Server, MySQL, MariaDB, Oracle, or MongoDB, and export geometry tables/collections back to vector files.
- Read Shapefile DBF attributes record-by-record, including DBF files larger than 2 GiB, and decode Chinese field names from `.cpg` or corrected content detection when `.cpg` is mislabeled.
- Preserve common metadata such as CRS, bbox, attributes, and parser-specific details.
- Transform coordinates between WGS84, WebMercator, CGCS2000, GCJ-02, BD-09, and supported `EPSG:xxxx` definitions.
- Detect common Chinese GIS text encodings from `.cpg`, TAB headers, valid UTF-8 DBF bytes, dBASE language drivers, and content heuristics; `Neutral` TAB charsets are treated as unspecified and probed from text fields.
- Decode MapInfo TAB `WindowsSimpChinese` field names and attribute values, plus common legacy lines, v500 `0x25` point-table lines, and v300 compressed/uncompressed region coordinate blocks into GeoJSON geometries.

## Requirements

- Node.js `>=18`
- npm `>=8` recommended

## Installation

From npm after publication:

```bash
npm install -g gis-read
gis --help
```

From a local package tarball:

```bash
npm install -g ./gis-read-1.0.7.tgz
gis --help
```

For project-local use:

```bash
npm install gis-read
npx gis --help
```

## CLI Quick Start

```bash
# Inspect metadata
gis info input.shp
gis detect input.kml

# Print parsed JSON to stdout
gis parse input.geojson --limit 5
gis parse input.geojson --no-pretty

# Convert formats
gis convert input.shp -o output.geojson
gis convert input.tab -o output.geojson
gis convert input.geojson -o output.kml
gis convert input.geojson -o output.esrijson -t esrijson
gis convert input.geojson -o output.csv
gis convert points.geojson -o points.shp -t shapefile
gis convert input.geojson -o output.mif
gis convert input.geojson -o output.tab -t tab

# GeoPackage (multi-layer support)
gis info input.gpkg                          # list all layers
gis convert input.gpkg -o output.geojson     # export all layers (one file per layer)
gis convert input.gpkg -o output.geojson --layer roads  # export specific layer
gis convert input.geojson -o output.gpkg     # write GeoPackage

# FlatGeobuf
gis convert input.geojson -o output.fgb      # write FlatGeobuf
gis convert input.fgb -o output.geojson      # read FlatGeobuf

# GML (Geography Markup Language)
gis convert input.geojson -o output.gml      # write GML
gis convert input.gml -o output.geojson      # read GML

# KMZ (Keyhole Markup Language Zipped)
gis convert input.kmz -o output.geojson       # read KMZ (writes to GeoJSON)
gis convert input.geojson -o output.kmz      # write KMZ (repacks doc.kml into ZIP)

# Generate MVT/PBF vector tiles
gis tile input.shp -o tiles --min-zoom 8 --max-zoom 14
gis tile input.geojson -o tiles --from-crs WGS84 --threads 4 --layer buildings

# Generate terrain-RGB PNG tiles from DEM (for MapboxGL)
gis terrain dem.tif -o terrain --max-zoom 12
gis terrain dem.tif -o terrain --max-zoom 10 --encoding terrarium

# Generate Cesium quantized-mesh-1.0 .terrain tiles from a DEM
gis terrain-cesium dem.tif -o cesium-terrain --max-level 10 --grid-size 32

# Clip a GeoTIFF raster by bbox and/or polygon mask
gis raster-clip dem.tif -o dem-clip.tif --bbox 102,28,104,30
gis raster-clip image.tif -o masked.tif --mask boundary.geojson --mask-crs WGS84
gis raster-clip dem.tif -o band1.tif --bbox 102,28,104,30 --bands 1

# Generate Cesium 3D Tiles (b3dm white models) from a building Shapefile
gis 3dtiles buildings.shp -o cesium-tiles --lod 12 --default-height 12
gis 3dtiles buildings.shp -o cesium-tiles --lod 13 --default-height 10 \
  --height-field HEIGHT --dem dem.tif --height-is-relative --overwrite

# Serve static files (terrain, PBF tiles, etc.) with CORS
# .terrain / .b3dm / .i3dm / .pnts / .cmpt files are auto-gzipped with
# Content-Encoding: gzip, ready for CesiumTerrainProvider and the 3D Tiles loaders
gis serve output/terrain
gis serve output/tiles --port 3000

# Import/export database geometry tables
gis db-import roads.shp --db postgresql --connection "$POSTGIS_URL" --srid 4326
gis db-import input.shp --db postgresql --connection "$POSTGIS_URL" --table public.roads --srid 4326
gis db-export --db sqlserver --connection "$MSSQL_URL" --table dbo.roads
gis db-export --db sqlserver --connection "$MSSQL_URL" --table dbo.roads -o roads.shp -t shapefile

# MySQL / MariaDB import/export (geometry columns via WKB)
gis db-import roads.shp --db mysql --connection "$MYSQL_URL" --table dbstudio_test.roads --srid 4326
gis db-import roads.shp --db mariadb --connection "$MARIADB_URL" --table dbstudio_test.roads
gis db-export --db mysql --connection "$MYSQL_URL" --table dbstudio_test.roads -o roads.geojson

# Oracle import/export (MDSYS.SDO_GEOMETRY)
gis db-import roads.shp --db oracle --connection "$ORACLE_URL" --table SYSTEM.ROADS --srid 4326
gis db-export --db oracle --connection "$ORACLE_URL" --table SYSTEM.ROADS -o roads.geojson

# MongoDB import/export (GeoJSON collections)
gis db-import input.geojson --db mongodb --connection "$MONGO_URI" --table gis.features
gis db-export --db mongodb --connection "$MONGO_URI" --table gis.features -o output.geojson
gis db-import input.shp --db mongodb --connection "$MONGO_URI" --db-name mydb --drop

# Stream large GeoJSON files
gis stream big.geojson -o big.kml
gis convert big.geojson -o big.geojson --stream

# Re-project GeoJSON
gis crs input.geojson --from WGS84 --to WebMercator -o output.geojson
gis crs-info BD09
```

When running from a source checkout instead of a global install:

```bash
npm install
npm run build
node dist/cli.js --help
```

## Supported Formats

| Format | Extensions | Read | Write | Notes |
| --- | --- | --- | --- | --- |
| Shapefile | `.shp` + sidecars | Yes | Yes | Reads DBF attributes without one huge Buffer, supports Chinese field names from `.cpg` or corrected GBK/GB18030 detection, and writes `.shp/.shx/.dbf/.cpg`; one geometry family per bundle. |
| MapInfo TAB | `.tab` + `.dat`/`.map`/`.id` | Yes | Yes | Native v300 format writing (no GDAL dependency); reads TAB charsets, Chinese attributes, common legacy line records, v500 `0x25` point-table lines, and v300 compressed/uncompressed regions; unsupported private `.map` records may return `null`. |
| GeoJSON | `.geojson`, `.json` | Yes | Yes | Streaming input and output supported. |
| KML | `.kml` | Yes | Yes | Supports Placemark, ExtendedData, Point, LineString, Polygon, MultiGeometry. |
| GPX | `.gpx` | Yes | Yes | Waypoints and tracks/routes; polygon output is skipped. |
| TopoJSON | `.topojson` | Yes | GeoJSON only | Expands shared arcs into coordinates. |
| CZML | `.czml` | Yes | GeoJSON only | Converts entity packets to features. |
| CSV/WKT | `.csv` | Yes | Yes | Writes attributes plus a `wkt` geometry column. |
| ESRI JSON | `.json` | Yes | Yes | Reads/writes ArcGIS-style geometry structures. |
| MapInfo MIF | `.mif` + `.mid` | Yes | Yes | Writes text `.mif` plus attribute `.mid`. |
| GeoPackage | `.gpkg` | Yes | Yes | Multi-layer support; `--layer` selects a specific layer; without `--layer`, each layer exports to a separate file. Also reads SpatiaLite `.sqlite` files. |
| MVT/PBF tiles | `/{z}/{x}/{y}.pbf` | No | Yes | Generated with `gis tile`; all input geometries are converted to WebMercator. |
| Terrain-RGB tiles | `/{z}/{x}/{y}.png` | No | Yes | Generated with `gis terrain`; reads DEM GeoTIFF, outputs Mapbox terrain-RGB encoded PNG tiles. |
| Cesium quantized-mesh | `/{z}/{x}/{y}.terrain` + `layer.json` | No | Yes | Generated with `gis terrain-cesium`; reads DEM GeoTIFF and emits Cesium `quantized-mesh-1.0` tiles in the GeographicTilingScheme (TMS). |
| Cesium 3D Tiles | `tileset.json` + `Tiles/{z}/{x}/{y}.b3dm` | No | Yes | Generated with `gis 3dtiles`; reads a building Shapefile (Polygon/PolygonZ/PolygonM) and emits b3dm white models. Optional DEM sampling produces ground-hugging buildings. |
| FlatGeobuf | `.fgb` | Yes | Yes | Performant binary format based on FlatBuffers; supports spatial indexing and streaming. |
| GML | `.gml` | Yes | Yes | OGC Geography Markup Language; supports GML 2/3 geometry types and feature collections. |
| KMZ | `.kmz` | Yes | Yes | ZIP archive containing `doc.kml`; KML is extracted and parsed using the same KML handler. Writing repacks `doc.kml` into a ZIP. |
| PostgreSQL/PostGIS | geometry tables | Yes | Yes | Uses WKB via `ST_AsBinary` and `ST_GeomFromWKB`; connection from `--connection` or `GIS_READ_PG_CONNECTION`. |
| PostgreSQL (no PostGIS) | GeoJSON text columns | Yes | Yes | Automatic fallback stores geometry as GeoJSON text when the `geometry` type is unavailable; text columns whose name contains `geo` are auto-detected on export. |
| MySQL / MariaDB | geometry tables | Yes | Yes | Uses WKB via `ST_AsBinary`/`ST_GeomFromWKB`; SRID 4326 uses lat/lon axis order and is swapped automatically; connections from `--connection`, `GIS_READ_MYSQL_CONNECTION`, or `GIS_READ_MARIADB_CONNECTION`. |
| Oracle | `MDSYS.SDO_GEOMETRY` tables | Yes | Yes | Binds SDO_GEOMETRY objects directly (no WKT 4000-byte limit); identifiers are upper-cased; connection from `--connection` or `GIS_READ_ORACLE_CONNECTION`. |
| MongoDB | GeoJSON collections | Yes | Yes | Stores features as GeoJSON documents; supports `db.collection` or explicit `--db-name`. |
| SQL Server | geometry tables | Yes | Yes | Uses WKB via `STAsBinary()` and `geometry::STGeomFromWKB`; connection from `--connection` or `GIS_READ_MSSQL_CONNECTION`. IP hosts automatically add `Encrypt=false` to avoid TLS SNI errors. |

## Library Usage

```ts
import {
  parseFile,
  parseShapefile,
  parseGeoJSON,
  writeGeoJSON,
  writeKML,
  writeCSV,
  writeMIF,
  writeShapefile,
  writeFile,
  tileFile,
  writeVectorTiles,
  importFileToDatabase,
  exportDatabaseTable,
  transformFeatures,
  parseGeoPackage,
  parseGeoPackageLayers,
  writeGeoPackage,
  listGeoPackageLayers,
} from 'gis-read';

const parsed = parseFile('input.shp');
console.log(parsed.features.length);

const geojson = writeGeoJSON(parsed, { precision: 6 });
const kml = writeKML(parsed, { precision: 6 });
const csv = writeCSV(parsed, { precision: 6 });
writeMIF(parsed, { outputPath: 'output.mif', precision: 6 });
writeShapefile(parseFile('points.geojson'), { outputPath: 'points.shp' });
writeFile(parsed, 'output.csv', 'csv', { precision: 6 });

const manual = parseShapefile('input.shp');
transformFeatures(manual.features, 'WGS84', 'WebMercator');

await tileFile('input.shp', {
  outputPath: 'tiles',
  minZoom: 8,
  maxZoom: 14,
  fromCrs: 'WGS84',
  threads: 4,
  layerName: 'buildings',
});

await importFileToDatabase('input.shp', {
  db: 'postgresql',
  connection: process.env.GIS_READ_PG_CONNECTION,
  table: 'public.roads', // optional; defaults to the input filename without extension
  srid: 4326,
});

await exportDatabaseTable({
  db: 'sqlserver',
  connection: process.env.GIS_READ_MSSQL_CONNECTION,
  table: 'dbo.roads',
  outputPath: 'roads.geojson', // optional; defaults to <table>.geojson
});

// GeoPackage: list layers and read specific layer
const layers = listGeoPackageLayers('input.gpkg');
console.log('Layers:', layers);

const gpkg = parseGeoPackage('input.gpkg', { layer: 'roads' });
console.log(gpkg.features.length);

// GeoPackage: write
writeGeoPackage(parsed, { outputPath: 'output.gpkg' });
```

Streaming GeoJSON:

```ts
import { parseGeoJSONStream } from 'gis-read';

for await (const feature of parseGeoJSONStream('big.geojson')) {
  console.log(feature.properties);
}
```

For large Shapefiles, `parseShapefile('input.shp', { limit: 10 })` reads only the first matching SHP/DBF records, which is useful for checking schema and encoding before a full conversion.

The main return shape is:

```ts
interface ParseResult {
  name?: string;
  features: Feature[];
  crs?: CRS;
  bbox?: [number, number, number, number];
  meta?: Record<string, unknown>;
}
```

## Development

```bash
npm install
npm test
npm run lint
npm run build
```

Useful commands:

```bash
# Run the TypeScript CLI directly
npm run dev -- info input.geojson

# Run the compiled CLI
npm start -- info input.geojson

# Create an npm tarball
npm pack
```

The test suite covers parser behavior, CLI conversion behavior, vector tile generation, database SQL/WKB/SDO behavior, streaming GeoJSON, CRS transforms, encoding detection, and error handling. Set `GIS_READ_TEST_PG_CONNECTION`, `GIS_READ_TEST_PLAIN_PG_CONNECTION`, `GIS_READ_TEST_MSSQL_CONNECTION`, `GIS_READ_TEST_MYSQL_CONNECTION`, `GIS_READ_TEST_MARIADB_CONNECTION`, `GIS_READ_TEST_ORACLE_CONNECTION`, or `GIS_READ_TEST_MONGO_CONNECTION` to enable the corresponding live import/export integration tests.

## Packaging

The npm package intentionally includes only runtime artifacts:

- `dist/`
- `README.md`
- `read.md`
- `操作手册.md`
- `LICENSE`

Large sample files, generated outputs, source tests, and development-only fixtures are not included in the package. `npm pack` runs `npm run build` first through the `prepack` script.

To inspect package contents before publishing:

```bash
npm pack --dry-run
```

To publish publicly:

```bash
npm publish --access public
```

### Offline Deployment (离线部署)

For servers without internet access, build a self-contained package that bundles all dependencies:

```bash
npm run pack:offline
```

This creates `gis-read-<version>-offline.tgz` (~1.2 MB) with all dependencies bundled. Transfer to the target server and install:

```bash
npm install -g gis-read-<version>-offline.tgz
gis --help
```

No `npm install` or internet connection is required on the target server. Only `node` (>= 18) needs to be pre-installed.

The offline package bundles:
- All pure JavaScript dependencies via esbuild
- `sql.js` WASM file for GeoPackage support
- `pg`/`mssql`/`mysql2`/`oracledb` are optional (only needed for database import/export)

Source repository: <https://github.com/younggis/gis-read>

## Repository Layout

```text
src/
  cli.ts                  CLI entry point
  index.ts                Public library exports
  crs.ts                  CRS definitions and transforms
  encoding.ts             Text encoding detection/decoding
  format-detect.ts        Format detection
  parsers/                Format-specific parsers and writers
test/
  cli.test.ts             CLI integration tests
  parsers.test.ts         Parser/writer/CRS/encoding tests
  streaming.test.ts       Streaming, logger, and error-boundary tests
操作手册.md                 Full Chinese operation manual
```

## Limitations

- Shapefile output writes one geometry family per bundle; split mixed Point/Line/Polygon data before exporting.
- Shapefile DBF reading avoids Node's 2 GiB single-Buffer limit, but normal `parse` and `convert` still materialize the returned features in memory. Use `gis parse input.shp --limit 10` to inspect very large data first.
- Vector tile generation writes XYZ `.pbf` directories only; MBTiles and GeoJSON tile output are not included.
- Vector tile input is parsed into memory before tiling; use `--threads` to parallelize tile encoding across worker threads.
- Database import auto-creates geometry tables and fails if the target table already exists; when `--table` is omitted, the input filename without extension is used as the table name.
- Imported attribute columns are sanitized and de-duplicated case-insensitively; source fields such as `ID` that collide with the internal `id` primary key are written as `ID_1`.
- Database export accepts a table name plus optional `--where`; when `--geom-column` is omitted, it auto-detects the only `geometry`/`geography`/`SDO_GEOMETRY` column (or the single GeoJSON text column on plain PostgreSQL). When `-o/--output` is omitted, output defaults to `<table>.geojson`. Arbitrary SQL export is not included.
- Derived database table names must be valid identifiers: letters/numbers/underscore, not starting with a number. Chinese letters are accepted; spaces and hyphens are rejected.
- SQL Server import/export uses the `mssql` package and supports the CommonJS default export shape used by `mssql@11`. For older SQL Server TLS setups, add `Encrypt=false` to the connection string or enable TLS 1.2 on the server; `TrustServerCertificate=true` skips certificate validation but does not disable encryption. When the server is a literal IP address, `gis` adds `Encrypt=false` automatically unless `Encrypt=` is already present.
- MySQL/MariaDB import/export uses `mysql2` and stores geometry with `ST_GeomFromWKB`/`ST_AsBinary`. With SRID 4326, MySQL expects lat/lon axis order, so coordinates are swapped on write and restored on export; other SRIDs are left unchanged.
- Oracle import/export uses `oracledb` Thin mode (no Oracle client install) and binds `MDSYS.SDO_GEOMETRY` objects directly, avoiding the `ORA-01461` limit of WKT strings over 4000 bytes. Table and column identifiers are upper-cased, so quoted mixed-case tables can be dropped/exported normally. CLOB attribute columns are fetched as strings.
- `raster-clip` reads and writes GeoTIFF only. `--bbox` is expressed in the raster's own CRS; the clipped extent is snapped to the source pixel grid. `--mask` crops to the mask bounding box (QGIS-style) and fills pixels outside the polygons with nodata (`--nodata`, or the source `GDAL_NODATA` tag). Mask coordinates are assumed to share the raster CRS unless `--mask-crs` is given. The output preserves the source CRS, sample type (including signed 16/32-bit integer DEM samples, not converted to float) and band layout (or the `--bands` subset).
- Encoding detection can recover mislabeled UTF-8 `.cpg` files and `Neutral` TAB headers when the original DBF/DAT bytes still contain Chinese text. Characters already replaced with literal `?` by the source exporter, or DBF field names truncated mid-character by the 11-byte dBASE name limit, cannot be reconstructed.
- MapInfo TAB output writes v300 format natively without GDAL. Multi-part geometries (MultiLineString, MultiPolygon) are merged into single objects; for true multi-part output, split into separate features.
- CSV output stores geometry as WKT in a single `wkt` column.
- GPX cannot represent polygons; polygon and multipolygon output is skipped.
- KML parsing focuses on static Placemark geometry and does not cover dynamic display features such as NetworkLink, Region, and LOD.
- GeoPackage reading loads the entire file into memory via sql.js (WASM); very large files may require significant RAM. Use `--layer` to process individual layers. The `_layer` property is added to each feature to preserve the source table name.
- Some MapInfo TAB `.map` private record types may produce `geometry: null`; attributes are still returned. Common legacy line records and v500 `0x25` point-table line records are decoded as `LineString` or `MultiLineString`, and v300 compressed/uncompressed region coordinate blocks are decoded as `Polygon` or `MultiPolygon`.

## Contributing

Contributions should include tests for new formats, conversion paths, or bug fixes. Run the full verification set before opening a pull request:

```bash
npm test
npm run lint
npm run build
npm pack --dry-run
```

Pull requests should describe the affected format or CLI behavior and include sample commands or fixtures when behavior changes.

## Security

Treat GIS files as untrusted input. Avoid running this tool on files from unknown sources in privileged environments. Do not commit `.env`, logs, generated output, or large local sample data.

## License

MIT

/**
 * Tests for the `raster-clip` command / clipGeoTIFF API.
 *
 * Fixtures are generated on the fly with geotiff's writeArrayBuffer so the
 * tests do not depend on a binary DEM checked into the repo.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fromArrayBuffer, writeArrayBuffer } from 'geotiff';
import proj4 from 'proj4';

import { clipGeoTIFF } from '../src/parsers/index.js';

const execFileAsync = promisify(execFile);
const SOURCE_CLI = path.resolve('src/cli.ts');

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'gis-read-raster-'));
}

/** 10x10 Float32 DEM, bbox [100,30,110,40] (EPSG:4326), value = row*10 + col. */
function writeDem(dir: string, opts: { srid?: number } = {}): string {
  const width = 10;
  const height = 10;
  const srid = opts.srid ?? 4326;
  const values = new Float32Array(width * height);
  for (let row = 0; row < height; row++) {
    for (let col = 0; col < width; col++) values[row * width + col] = row * 10 + col;
  }
  const buffer = writeArrayBuffer(values, {
    height,
    width,
    ModelPixelScale: [1, 1, 0],
    ModelTiepoint: [0, 0, 0, 100, 40, 0],
    GeographicTypeGeoKey: srid,
    GDAL_NODATA: '-9999',
  });
  const file = path.join(dir, 'dem.tif');
  fs.writeFileSync(file, Buffer.from(buffer));
  return file;
}

/** Node Buffers share a pooled ArrayBuffer, so slice to the exact bytes. */
function arrayBufferOf(file: string): ArrayBuffer {
  const buf = fs.readFileSync(file);
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
}

async function readRaster(file: string) {
  const tiff = await fromArrayBuffer(arrayBufferOf(file));
  const image = await tiff.getImage();
  const rasters = await image.readRasters({ interleave: false });
  return {
    width: image.getWidth(),
    height: image.getHeight(),
    bbox: image.getBoundingBox() as [number, number, number, number],
    values: rasters[0] as Float32Array,
  };
}

function squareMask(bbox: [number, number, number, number]) {
  const [minX, minY, maxX, maxY] = bbox;
  return [{
    type: 'Feature' as const,
    properties: {},
    geometry: {
      type: 'Polygon',
      coordinates: [[[minX, minY], [maxX, minY], [maxX, maxY], [minX, maxY], [minX, minY]]],
    },
  }];
}

test('clipGeoTIFF clips by bbox and keeps pixel values aligned', async () => {
  const dir = tempDir();
  const input = writeDem(dir);
  const output = path.join(dir, 'clip.tif');

  const summary = await clipGeoTIFF(input, { bbox: [102, 32, 106, 36], outputPath: output });

  assert.deepEqual(summary.bbox, [102, 32, 106, 36]);
  assert.equal(summary.width, 4);
  assert.equal(summary.height, 4);

  const clipped = await readRaster(output);
  assert.equal(clipped.width, 4);
  assert.equal(clipped.height, 4);
  assert.deepEqual(clipped.bbox, [102, 32, 106, 36]);
  // Source row 4, cols 2..5 => 42,43,44,45.
  assert.deepEqual(Array.from(clipped.values.slice(0, 4)), [42, 43, 44, 45]);
  assert.deepEqual(Array.from(clipped.values.slice(12, 16)), [72, 73, 74, 75]);
});

test('clipGeoTIFF clamps a bbox larger than the raster', async () => {
  const dir = tempDir();
  const input = writeDem(dir);
  const output = path.join(dir, 'clip.tif');

  const summary = await clipGeoTIFF(input, { bbox: [90, 20, 120, 50], outputPath: output });
  assert.deepEqual(summary.bbox, [100, 30, 110, 40]);
  assert.equal(summary.width, 10);
  assert.equal(summary.height, 10);
});

test('clipGeoTIFF rejects a bbox outside the raster', async () => {
  const dir = tempDir();
  const input = writeDem(dir);
  await assert.rejects(
    clipGeoTIFF(input, { bbox: [200, 200, 210, 210], outputPath: path.join(dir, 'clip.tif') }),
    /does not intersect/i,
  );
});

test('clipGeoTIFF masks pixels outside polygon features with nodata', async () => {
  const dir = tempDir();
  const input = writeDem(dir);
  const output = path.join(dir, 'mask.tif');

  // Two disjoint squares: the extent follows the mask bbox (100..108) and the
  // gap columns (5 and 6) are filled with nodata.
  const summary = await clipGeoTIFF(input, {
    mask: [...squareMask([100, 30, 105, 40]), ...squareMask([107, 30, 108, 40])],
    outputPath: output,
  });

  assert.equal(summary.width, 8);
  assert.equal(summary.height, 10);
  assert.equal(summary.maskedPixels, 20);

  const clipped = await readRaster(output);
  assert.deepEqual(Array.from(clipped.values.slice(0, 8)), [0, 1, 2, 3, 4, -9999, -9999, 7]);
  assert.deepEqual(Array.from(clipped.values.slice(40, 48)), [50, 51, 52, 53, 54, -9999, -9999, 57]);
});

test('clipGeoTIFF reprojects mask coordinates from --mask-crs', async () => {
  const dir = tempDir();
  const input = writeDem(dir);
  const output = path.join(dir, 'mask-crs.tif');

  const project = ([x, y]: number[]) => proj4('EPSG:4326', 'EPSG:3857', [x, y]);
  const min = project([100, 30]);
  const max = project([105, 40]);
  const summary = await clipGeoTIFF(input, {
    mask: squareMask([min[0], min[1], max[0], max[1]]),
    maskCrs: 'EPSG:3857',
    outputPath: output,
  });

  // Without the maskCrs re-projection these 3857 coordinates would not
  // intersect the small 4326 raster at all, so a near-[100,30,105,40]
  // extent proves the transform ran (allow 1 pixel for rounding).
  assert.ok(summary.width >= 5 && summary.width <= 6, `width ${summary.width}`);
  assert.ok(Math.abs(summary.bbox[0] - 100) <= 1, `bbox[0] ${summary.bbox[0]}`);
  assert.ok(Math.abs(summary.bbox[1] - 30) <= 1, `bbox[1] ${summary.bbox[1]}`);
  assert.ok(Math.abs(summary.bbox[2] - 105) <= 1.5, `bbox[2] ${summary.bbox[2]}`);
  assert.ok(Math.abs(summary.bbox[3] - 40) <= 1.5, `bbox[3] ${summary.bbox[3]}`);
});

test('clipGeoTIFF selects a subset of bands', async () => {
  const dir = tempDir();
  const width = 4;
  const height = 4;
  const band1 = new Float32Array(width * height).map((_, i) => i + 1);
  const band2 = new Float32Array(width * height).map((_, i) => (i + 1) * 10);
  // Interleaved [b1, b2] pixel pairs with explicit sample metadata.
  const interleaved = new Float32Array(width * height * 2);
  for (let i = 0; i < width * height; i++) {
    interleaved[i * 2] = band1[i];
    interleaved[i * 2 + 1] = band2[i];
  }
  const input = path.join(dir, 'two-band.tif');
  fs.writeFileSync(input, Buffer.from(writeArrayBuffer(interleaved, {
    height,
    width,
    BitsPerSample: [32, 32],
    SampleFormat: [3, 3],
    SamplesPerPixel: [2],
    PhotometricInterpretation: 1,
    ModelPixelScale: [1, 1, 0],
    ModelTiepoint: [0, 0, 0, 100, 40, 0],
    GeographicTypeGeoKey: 4326,
  })));

  const output = path.join(dir, 'band2.tif');
  const summary = await clipGeoTIFF(input, { bbox: [100, 36, 104, 40], bands: [2], outputPath: output });
  assert.equal(summary.bands, 1);

  const tiff = await fromArrayBuffer(arrayBufferOf(output));
  const image = await tiff.getImage();
  const rasters = await image.readRasters({ interleave: false });
  assert.equal(rasters.length, 1);
  assert.deepEqual(Array.from(rasters[0] as Float32Array).slice(0, 4), [10, 20, 30, 40]);
});

test('clipGeoTIFF preserves signed 16-bit samples', async () => {
  const dir = tempDir();
  const width = 4;
  const height = 4;
  // Int16 data written as raw Uint16 bit patterns with SampleFormat=2.
  const raw = new Uint16Array(width * height);
  for (let i = 0; i < raw.length; i++) raw[i] = i === 0 ? 0x8000 : i; // 0x8000 === -32768 as Int16
  const input = path.join(dir, 'int16.tif');
  fs.writeFileSync(input, Buffer.from(writeArrayBuffer(raw, {
    height,
    width,
    BitsPerSample: [16],
    SampleFormat: [2],
    SamplesPerPixel: [1],
    PhotometricInterpretation: 1,
    ModelPixelScale: [1, 1, 0],
    ModelTiepoint: [0, 0, 0, 100, 40, 0],
    GeographicTypeGeoKey: 4326,
    GDAL_NODATA: '-32768',
  })));

  const output = path.join(dir, 'int16-clip.tif');
  await clipGeoTIFF(input, { bbox: [100, 36, 104, 40], outputPath: output });

  const tiff = await fromArrayBuffer(arrayBufferOf(output));
  const image = await tiff.getImage();
  const rasters = await image.readRasters({ interleave: false });
  assert.equal(rasters[0].constructor.name, 'Int16Array');
  assert.deepEqual(
    Array.from(rasters[0] as Int16Array),
    [-32768, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
  );
});

test('CLI raster-clip writes a clipped GeoTIFF', async () => {
  const dir = tempDir();
  const input = writeDem(dir);
  const output = path.join(dir, 'cli-clip.tif');

  const { stderr } = await execFileAsync(
    process.execPath,
    ['--import', 'tsx', SOURCE_CLI, 'raster-clip', input, '-o', output, '--bbox', '102,32,106,36', '--log-level', 'silent'],
    { cwd: path.resolve('.'), timeout: 120_000 },
  );
  assert.equal(stderr.trim(), '');
  assert.ok(fs.existsSync(output));

  const clipped = await readRaster(output);
  assert.equal(clipped.width, 4);
  assert.equal(clipped.height, 4);
  assert.deepEqual(clipped.bbox, [102, 32, 106, 36]);
});

test('CLI raster-clip requires a bbox or a mask', async () => {
  const dir = tempDir();
  const input = writeDem(dir);
  await assert.rejects(
    execFileAsync(
      process.execPath,
      ['--import', 'tsx', SOURCE_CLI, 'raster-clip', input, '-o', path.join(dir, 'out.tif'), '--log-level', 'error'],
      { cwd: path.resolve('.'), timeout: 120_000 },
    ),
    /--bbox|--mask/,
  );
});

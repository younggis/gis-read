/**
 * Raster clipping for GeoTIFF files.
 *
 * Two modes, combinable:
 *   - bbox: clip to a rectangular extent (in the raster's own CRS)
 *   - mask: keep only pixels inside polygon features (optionally re-projected)
 *
 * The output is a GeoTIFF with the same CRS, sample type and band layout
 * (or a selected subset of bands). Masked-out pixels are set to the nodata
 * value (from --nodata or the source GDAL_NODATA tag).
 */
import * as fs from 'node:fs';
import { fromFile, writeArrayBuffer } from 'geotiff';
import { normalizeId, transformGeometry } from '../crs.js';
import type { Feature, Geometry } from '../types.js';

export interface RasterClipOptions {
  /** Target extent [minX, minY, maxX, maxY] in the raster's own CRS. */
  bbox?: [number, number, number, number];
  /** Polygon features delimiting the kept area. */
  mask?: Feature[];
  /** CRS of the mask features (defaults to the raster CRS). */
  maskCrs?: string;
  /** 1-based band numbers to keep (defaults to all bands). */
  bands?: number[];
  /** Override the nodata value written for masked-out pixels. */
  nodata?: number;
  outputPath?: string;
}

export interface RasterClipSummary {
  width: number;
  height: number;
  bbox: [number, number, number, number];
  bands: number;
  /** Pixels set to nodata because they fall outside the mask (mask mode only). */
  maskedPixels?: number;
  nodata: number;
  outputPath?: string;
}

type Ring = number[][];

export async function clipGeoTIFF(inputPath: string, options: RasterClipOptions): Promise<RasterClipSummary> {
  if (!options.bbox && !options.mask?.length) {
    throw new Error('raster-clip requires --bbox or --mask.');
  }

  const tiff = await fromFile(inputPath);
  const image = await tiff.getImage();
  const imageWidth = image.getWidth();
  const imageHeight = image.getHeight();
  const fullBbox = image.getBoundingBox() as [number, number, number, number];
  const pixelWidth = (fullBbox[2] - fullBbox[0]) / imageWidth;
  const pixelHeight = (fullBbox[3] - fullBbox[1]) / imageHeight;

  const geoKeys = image.getGeoKeys() as Record<string, number> | undefined;
  const rasterCrs = geoKeys?.ProjectedCSTypeGeoKey
    ? `EPSG:${geoKeys.ProjectedCSTypeGeoKey}`
    : `EPSG:${geoKeys?.GeographicTypeGeoKey ?? 4326}`;
  const isProjected = Boolean(geoKeys?.ProjectedCSTypeGeoKey);

  const rings = options.mask?.length
    ? maskRings(options.mask, options.maskCrs ?? rasterCrs, rasterCrs)
    : [];

  // Target extent: intersect the requested bbox with the mask extent (if any)
  // and with the raster extent.
  const requested = options.bbox ?? bboxOfRings(rings);
  if (!requested) throw new Error('--mask contains no Polygon/MultiPolygon features.');
  const target: [number, number, number, number] = [
    Math.max(requested[0], fullBbox[0]),
    Math.max(requested[1], fullBbox[1]),
    Math.min(requested[2], fullBbox[2]),
    Math.min(requested[3], fullBbox[3]),
  ];
  if (target[2] <= target[0] || target[3] <= target[1]) {
    throw new Error(`Clip extent [${requested.join(', ')}] does not intersect the raster extent [${fullBbox.join(', ')}].`);
  }

  const colStart = clamp(Math.floor((target[0] - fullBbox[0]) / pixelWidth), 0, imageWidth);
  const colEnd = clamp(Math.ceil((target[2] - fullBbox[0]) / pixelWidth), 0, imageWidth);
  const rowStart = clamp(Math.floor((fullBbox[3] - target[3]) / pixelHeight), 0, imageHeight);
  const rowEnd = clamp(Math.ceil((fullBbox[3] - target[1]) / pixelHeight), 0, imageHeight);
  const width = colEnd - colStart;
  const height = rowEnd - rowStart;
  if (width <= 0 || height <= 0) throw new Error('Clip window is empty.');

  const clipBbox: [number, number, number, number] = [
    fullBbox[0] + colStart * pixelWidth,
    fullBbox[3] - rowEnd * pixelHeight,
    fullBbox[0] + colEnd * pixelWidth,
    fullBbox[3] - rowStart * pixelHeight,
  ];

  const bandCount = image.getSamplesPerPixel();
  const samples = (options.bands ?? Array.from({ length: bandCount }, (_, i) => i + 1))
    .map((band) => {
      if (!Number.isInteger(band) || band < 1 || band > bandCount) {
        throw new Error(`Band ${band} is out of range (raster has ${bandCount} band${bandCount === 1 ? '' : 's'}).`);
      }
      return band - 1;
    });

  // geotiff windows are [x0, y0, x1, y1] pixel extents, not [x, y, width, height].
  const rasters = await image.readRasters({ window: [colStart, rowStart, colEnd, rowEnd], samples, interleave: false });
  const nodata = options.nodata ?? image.getGDALNoData() ?? 0;
  const bandArrays = rasters.map((band) => band as unknown as ArrayLike<number> & { constructor: { name: string } });

  let maskedPixels = 0;
  if (rings.length) {
    for (let row = 0; row < height; row++) {
      const y = clipBbox[3] - (row + 0.5) * pixelHeight;
      for (let col = 0; col < width; col++) {
        const x = clipBbox[0] + (col + 0.5) * pixelWidth;
        // Even-odd across every ring: points inside a hole toggle back out.
        let inside = false;
        for (const ring of rings) if (pointInRing(x, y, ring)) inside = !inside;
        if (inside) continue;
        const index = row * width + col;
        for (const band of bandArrays) (band as unknown as number[])[index] = nodata;
        maskedPixels++;
      }
    }
  }

  // Flatten band-major arrays into one pixel-interleaved typed array so the
  // GeoTIFF writer preserves the original sample type.
  const sourceType = (rasters[0] as unknown as ArrayLike<number>).constructor as unknown as { name: string };
  const SampleType = writerSampleType(sourceType.name);
  const interleaved = new SampleType(width * height * samples.length) as {
    [index: number]: number;
    BYTES_PER_ELEMENT: number;
    length: number;
  };
  for (let band = 0; band < bandArrays.length; band++) {
    for (let i = 0; i < width * height; i++) {
      interleaved[i * bandArrays.length + band] = bandArrays[band][i];
    }
  }

  const sampleFormat = sampleFormatOf(sourceType.name);
  const bitsPerSample = 8 * interleaved.BYTES_PER_ELEMENT;
  const metadata: Record<string, unknown> = {
    height,
    width,
    BitsPerSample: Array(bandArrays.length).fill(bitsPerSample),
    SampleFormat: Array(bandArrays.length).fill(sampleFormat),
    SamplesPerPixel: [bandArrays.length],
    PhotometricInterpretation: bandArrays.length === 3 ? 2 : 1,
    PlanarConfiguration: 1,
    ModelPixelScale: [pixelWidth, pixelHeight, 0],
    ModelTiepoint: [0, 0, 0, clipBbox[0], clipBbox[3], 0],
    GDAL_NODATA: String(nodata),
    GTModelTypeGeoKey: isProjected ? 1 : 2,
    GTRasterTypeGeoKey: 1,
  };
  if (isProjected) metadata.ProjectedCSTypeGeoKey = geoKeys!.ProjectedCSTypeGeoKey;
  else metadata.GeographicTypeGeoKey = geoKeys?.GeographicTypeGeoKey ?? 4326;

  const buffer = writeArrayBuffer(interleaved as unknown as Float32Array, metadata as any);
  if (options.outputPath) fs.writeFileSync(options.outputPath, Buffer.from(buffer));

  return {
    width,
    height,
    bbox: clipBbox,
    bands: bandArrays.length,
    maskedPixels: rings.length ? maskedPixels : undefined,
    nodata,
    outputPath: options.outputPath,
  };
}

function maskRings(features: Feature[], maskCrs: string, rasterCrs: string): Ring[] {
  const needsTransform = normalizeId(maskCrs) !== normalizeId(rasterCrs);
  const rings: Ring[] = [];
  for (const feature of features) {
    let geometry: Geometry | null = feature.geometry;
    if (!geometry) continue;
    if (needsTransform) {
      const transformed = transformGeometry(geometry, maskCrs, rasterCrs);
      if (!transformed) continue;
      geometry = transformed as Geometry;
    }
    const polygons: number[][][][] = geometry.type === 'Polygon'
      ? [geometry.coordinates as number[][][]]
      : geometry.type === 'MultiPolygon'
        ? (geometry.coordinates as number[][][][])
        : [];
    for (const polygon of polygons) {
      for (const ring of polygon) rings.push(ring);
    }
  }
  return rings;
}

function bboxOfRings(rings: Ring[]): [number, number, number, number] | undefined {
  if (!rings.length) return undefined;
  const bbox: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const ring of rings) {
    for (const [x, y] of ring) {
      if (x < bbox[0]) bbox[0] = x;
      if (y < bbox[1]) bbox[1] = y;
      if (x > bbox[2]) bbox[2] = x;
      if (y > bbox[3]) bbox[3] = y;
    }
  }
  return bbox;
}

/** Even-odd ray casting across all rings, so holes are excluded naturally. */
function pointInRing(x: number, y: number, ring: Ring): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/**
 * The geotiff writer only supports Float64/Float32/Uint32/Uint16/Uint8 arrays.
 * Signed integers are written through their unsigned counterpart: the bit
 * pattern is identical and SampleFormat keeps the signed interpretation.
 */
function writerSampleType(sourceName: string): new (length: number) => { [index: number]: number; BYTES_PER_ELEMENT: number; length: number } {
  const supported: Record<string, new (length: number) => any> = {
    Float64Array,
    Float32Array,
    Uint32Array,
    Uint16Array,
    Uint8Array,
  };
  if (supported[sourceName]) return supported[sourceName];
  if (sourceName === 'Int8Array') return Uint8Array;
  if (sourceName === 'Int16Array') return Uint16Array;
  if (sourceName === 'Int32Array') return Uint32Array;
  throw new Error(`Unsupported raster sample type: ${sourceName}`);
}

function sampleFormatOf(typeName: string): number {
  if (/^Float/.test(typeName)) return 3;
  if (/^Int/.test(typeName)) return 2;
  return 1;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

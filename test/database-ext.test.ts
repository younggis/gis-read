import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  exportDatabaseTable,
  importFileToDatabase,
  normalizeDatabaseKind,
  prepareSqlServerConnection,
} from '../src/database/index.js';
import {
  buildMysqlCreateTableSQL,
  buildMysqlInsertSQL,
  buildMysqlSelectSQL,
  normalizeTableName as normalizeMysqlTableName,
} from '../src/database/mysql.js';
import {
  buildOracleCreateTableSQL,
  buildOracleInsertSQL,
  buildOracleSelectSQL,
  geometryToSdo,
  normalizeOracleTableName,
  sdoToGeometry,
} from '../src/database/oracle.js';
import {
  buildPostgresTextCreateTableSQL,
  buildPostgresTextInsertSQL,
  buildPostgresTextSelectSQL,
} from '../src/database/postgresql.js';
import { inferDatabaseColumns } from '../src/database/schema.js';
import { parseGeoJSON } from '../src/parsers/geojson.js';
import type { Feature } from '../src/types.js';

const COLUMNS = inferDatabaseColumns([
  {
    type: 'Feature',
    properties: { name: 'A', lanes: 2, active: true, nested: { a: 1 } },
    geometry: null,
  } as Feature,
]);

// --- normalizeDatabaseKind -------------------------------------------------

test('normalizeDatabaseKind accepts all supported databases case-insensitively', () => {
  assert.equal(normalizeDatabaseKind('postgresql'), 'postgresql');
  assert.equal(normalizeDatabaseKind('PG'), 'postgresql');
  assert.equal(normalizeDatabaseKind('sqlserver'), 'sqlserver');
  assert.equal(normalizeDatabaseKind('mssql'), 'sqlserver');
  assert.equal(normalizeDatabaseKind('mysql'), 'mysql');
  assert.equal(normalizeDatabaseKind('MariaDB'), 'mariadb');
  assert.equal(normalizeDatabaseKind('oracle'), 'oracle');
  assert.equal(normalizeDatabaseKind('MONGODB'), 'mongodb');
  assert.throws(() => normalizeDatabaseKind('sqlite'), /Unsupported database/i);
});

// --- SQL Server IP/TLS fix --------------------------------------------------

test('prepareSqlServerConnection disables TLS for IP addresses', () => {
  const conn = 'Server=127.0.0.1,21433;Database=dbstudio_test;User Id=sa;TrustServerCertificate=true';
  const prepared = prepareSqlServerConnection(conn);
  assert.match(prepared, /Encrypt=false/i);
  assert.match(prepared, /TrustServerCertificate=true/i);
});

test('prepareSqlServerConnection leaves explicit encryption and hostnames alone', () => {
  const encrypted = 'Server=myserver;Database=x;Encrypt=true';
  assert.equal(prepareSqlServerConnection(encrypted), encrypted);
  const hostname = 'Server=myserver;Database=x;TrustServerCertificate=true';
  assert.equal(prepareSqlServerConnection(hostname), hostname);
});

// --- MySQL / MariaDB SQL builders ------------------------------------------

test('MySQL SQL builders quote backticks and use WKB spatial functions', () => {
  const table = normalizeMysqlTableName('dbstudio_test.roads');
  const createSQL = buildMysqlCreateTableSQL(table, COLUMNS, 'geom');
  const insertSQL = buildMysqlInsertSQL(table, COLUMNS, 'geom', 4326);
  const selectSQL = buildMysqlSelectSQL(table, ['name', 'lanes'], 'geom');

  assert.match(createSQL, /CREATE TABLE IF NOT EXISTS `dbstudio_test`\.`roads`/);
  assert.match(createSQL, /`id` BIGINT AUTO_INCREMENT PRIMARY KEY/);
  assert.match(createSQL, /`geom` GEOMETRY NOT NULL/);
  assert.match(createSQL, /`active` TINYINT\(1\)/);
  assert.match(createSQL, /`nested` LONGTEXT/);
  assert.match(insertSQL, /INSERT INTO `dbstudio_test`\.`roads`/);
  assert.match(insertSQL, /ST_GeomFromWKB\(\?, 4326\)/);
  assert.match(selectSQL, /ST_AsBinary\(`geom`\) AS `__geom_wkb`/);
  assert.match(selectSQL, /FROM `dbstudio_test`\.`roads`/);
});

// --- Plain PostgreSQL (no PostGIS) text fallback ---------------------------

test('PostgreSQL text fallback builders store geometry as GeoJSON text', () => {
  const table = normalizeMysqlTableName('public.roads');
  const createSQL = buildPostgresTextCreateTableSQL(table, COLUMNS, 'geom');
  const insertSQL = buildPostgresTextInsertSQL(table, COLUMNS, 'geom');
  const selectSQL = buildPostgresTextSelectSQL(table, ['name'], 'geom');

  assert.match(createSQL, /CREATE TABLE "public"\."roads"/);
  assert.match(createSQL, /"geom" TEXT/);
  assert.match(insertSQL, /INSERT INTO "public"\."roads"/);
  assert.match(insertSQL, /\$2/);
  assert.doesNotMatch(insertSQL, /ST_GeomFromWKB/);
  assert.match(selectSQL, /"geom" AS "__geom_geojson"/);
});

// --- Oracle SDO_GEOMETRY conversion -----------------------------------------

test('Oracle table names are normalized to upper case', () => {
  assert.deepEqual(normalizeOracleTableName('system.sample_points'), {
    schema: 'SYSTEM',
    table: 'SAMPLE_POINTS',
  });
  assert.deepEqual(normalizeOracleTableName('sample_points'), { table: 'SAMPLE_POINTS' });
});

test('Oracle SQL builders quote upper-case identifiers and use SDO_GEOMETRY', () => {
  const table = normalizeOracleTableName('system.roads');
  const createSQL = buildOracleCreateTableSQL(table, COLUMNS, 'GEOM');
  const insertSQL = buildOracleInsertSQL(table, COLUMNS, 'GEOM');
  const selectSQL = buildOracleSelectSQL(table, ['NAME', 'LANES'], 'GEOM');

  assert.match(createSQL, /CREATE TABLE "SYSTEM"\."ROADS"/);
  assert.match(createSQL, /"GEOM" MDSYS\.SDO_GEOMETRY/);
  assert.match(insertSQL, /INSERT INTO "SYSTEM"\."ROADS"/);
  assert.match(insertSQL, /"GEOM"\) VALUES/);
  assert.match(selectSQL, /"GEOM" AS "__geom_sdo"/);
});

test('geometryToSdo converts Point to SDO_POINT', () => {
  const sdo = geometryToSdo({ type: 'Point', coordinates: [116.391, 39.907] });
  assert.equal(sdo.SDO_GTYPE, 2001);
  assert.equal(sdo.SDO_SRID, 4326);
  assert.equal(sdo.SDO_POINT.X, 116.391);
  assert.equal(sdo.SDO_POINT.Y, 39.907);
  assert.equal(sdo.SDO_ORDINATES, null);
  assert.deepEqual(sdoToGeometry(sdo), { type: 'Point', coordinates: [116.391, 39.907] });
});

test('geometryToSdo converts LineString to SDO_ORDINATES', () => {
  const sdo = geometryToSdo({ type: 'LineString', coordinates: [[1, 2], [3, 4]] });
  assert.equal(sdo.SDO_GTYPE, 2002);
  assert.deepEqual(sdo.SDO_ELEM_INFO, [1, 2, 1]);
  assert.deepEqual(sdo.SDO_ORDINATES, [1, 2, 3, 4]);
  assert.deepEqual(sdoToGeometry(sdo), { type: 'LineString', coordinates: [[1, 2], [3, 4]] });
});

test('geometryToSdo converts Polygon rings with Oracle orientation', () => {
  const sdo = geometryToSdo({
    type: 'Polygon',
    coordinates: [
      [[0, 0], [4, 0], [4, 4], [0, 0]], // exterior CCW
      [[1, 1], [2, 1], [2, 2], [1, 1]], // hole CCW -> should be reversed to CW
    ],
  });
  assert.equal(sdo.SDO_GTYPE, 2003);
  assert.deepEqual(sdo.SDO_ELEM_INFO, [1, 1003, 1, 9, 2003, 1]);
  assert.deepEqual(sdo.SDO_ORDINATES, [0, 0, 4, 0, 4, 4, 0, 0, 1, 1, 2, 2, 2, 1, 1, 1]);
});

test('sdoToGeometry rebuilds a polygon with a hole', () => {
  const geometry = sdoToGeometry({
    SDO_GTYPE: 2003,
    SDO_SRID: 4326,
    SDO_POINT: null,
    SDO_ELEM_INFO: [1, 1003, 1, 9, 2003, 1],
    SDO_ORDINATES: [0, 0, 4, 0, 4, 4, 0, 0, 1, 1, 2, 2, 2, 1, 1, 1],
  });
  assert.deepEqual(geometry, {
    type: 'Polygon',
    coordinates: [
      [[0, 0], [4, 0], [4, 4], [0, 0]],
      [[1, 1], [2, 2], [2, 1], [1, 1]],
    ],
  });
});

test('geometryToSdo converts MultiLineString and MultiPolygon', () => {
  const ml = geometryToSdo({
    type: 'MultiLineString',
    coordinates: [[[1, 2], [3, 4]], [[5, 6], [7, 8]]],
  });
  assert.equal(ml.SDO_GTYPE, 2006);
  assert.deepEqual(ml.SDO_ELEM_INFO, [1, 2, 1, 5, 2, 1]);

  const mp = geometryToSdo({
    type: 'MultiPolygon',
    coordinates: [
      [[[0, 0], [1, 0], [1, 1], [0, 0]]],
      [[[2, 2], [3, 2], [3, 3], [2, 2]]],
    ],
  });
  assert.equal(mp.SDO_GTYPE, 2007);
  assert.deepEqual(mp.SDO_ELEM_INFO, [1, 1003, 1, 9, 1003, 1]);
});

// --- Live-database round trips (opt-in via env vars) -----------------------

interface IntegrationCase {
  name: string;
  db: 'postgresql' | 'sqlserver' | 'mysql' | 'mariadb' | 'oracle' | 'mongodb';
  env: string;
}

const INTEGRATION_CASES: IntegrationCase[] = [
  { name: 'postgis', db: 'postgresql', env: 'GIS_READ_TEST_PG_CONNECTION' },
  { name: 'plain-postgres', db: 'postgresql', env: 'GIS_READ_TEST_PLAIN_PG_CONNECTION' },
  { name: 'sqlserver', db: 'sqlserver', env: 'GIS_READ_TEST_MSSQL_CONNECTION' },
  { name: 'mysql', db: 'mysql', env: 'GIS_READ_TEST_MYSQL_CONNECTION' },
  { name: 'mariadb', db: 'mariadb', env: 'GIS_READ_TEST_MARIADB_CONNECTION' },
  { name: 'oracle', db: 'oracle', env: 'GIS_READ_TEST_ORACLE_CONNECTION' },
  { name: 'mongodb', db: 'mongodb', env: 'GIS_READ_TEST_MONGO_CONNECTION' },
];

function makeFeatureFile(dir: string): string {
  const input = path.join(dir, 'roundtrip.geojson');
  fs.writeFileSync(input, JSON.stringify({
    type: 'FeatureCollection',
    features: [
      { type: 'Feature', properties: { id: 1, name: 'pt' }, geometry: { type: 'Point', coordinates: [116.391, 39.907] } },
      { type: 'Feature', properties: { id: 2, name: 'ln' }, geometry: { type: 'LineString', coordinates: [[116.391, 39.907], [116.4, 39.91]] } },
      { type: 'Feature', properties: { id: 3, name: 'pl' }, geometry: { type: 'Polygon', coordinates: [[[116.39, 39.9], [116.41, 39.9], [116.41, 39.92], [116.39, 39.9]]] } },
    ],
  }));
  return input;
}

function sampleTableName(db: IntegrationCase['db']): string {
  if (db === 'postgresql') return 'public.sample_points';
  if (db === 'sqlserver') return 'dbo.sample_points';
  if (db === 'oracle') return 'SYSTEM.SAMPLE_POINTS';
  return 'dbstudio_test.sample_points';
}

for (const cfg of INTEGRATION_CASES) {
  const connection = process.env[cfg.env];
  test(`${cfg.name} db-import/db-export round trip`, {
    skip: connection ? false : `${cfg.env} is not set`,
    timeout: 120_000,
  }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `gis-read-${cfg.name}-`));
    const input = makeFeatureFile(dir);
    const output = path.join(dir, 'output.geojson');
    const table = `gis_read_it_${cfg.name.replace(/-/g, '_')}_${Date.now()}`;

    const imported = await importFileToDatabase(input, {
      db: cfg.db,
      connection: connection!,
      table,
      srid: 4326,
    });
    assert.equal(imported.featureCount, 3);

    const exported = await exportDatabaseTable({
      db: cfg.db,
      connection: connection!,
      table,
      outputPath: output,
    });
    assert.equal(exported.featureCount, 3);
    const result = parseGeoJSON(fs.readFileSync(output));
    assert.equal(result.features.length, 3);
    const types = result.features.map((f) => f.geometry?.type).sort();
    assert.deepEqual(types, ['LineString', 'Point', 'Polygon']);
  });

  test(`${cfg.name} exports the documented sample_points table`, {
    skip: connection ? false : `${cfg.env} is not set`,
    timeout: 120_000,
  }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `gis-read-sample-${cfg.name}-`));
    const output = path.join(dir, 'sample_points.geojson');
    const exported = await exportDatabaseTable({
      db: cfg.db,
      connection: connection!,
      table: sampleTableName(cfg.db),
      outputPath: output,
    });
    assert.equal(exported.featureCount, 820);
    const result = parseGeoJSON(fs.readFileSync(output));
    assert.equal(result.features.length, 820);
    assert.ok(result.features.every((f) => f.geometry?.type === 'Point'));
  });
}

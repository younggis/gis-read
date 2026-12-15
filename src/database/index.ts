import type { Format } from '../format-detect.js';
import type { Feature, ParseResult } from '../types.js';
import { detectFormat } from '../format-detect.js';
import { parseFile, writeFile } from '../parsers/index.js';
import { transformFeatures } from '../crs.js';
import { encodeWKB, decodeWKB } from './wkb.js';
import { inferDatabaseColumns, type DatabaseColumn } from './schema.js';
import {
  buildPostgresCreateTableSQL,
  buildPostgresInsertSQL,
  buildPostgresSelectSQL,
  buildPostgresTextCreateTableSQL,
  buildPostgresTextInsertSQL,
  buildPostgresTextSelectSQL,
  normalizeTableName as normalizePostgresTableName,
} from './postgresql.js';
import {
  buildSqlServerCreateTableSQL,
  buildSqlServerInsertSQL,
  buildSqlServerSelectSQL,
  normalizeTableName as normalizeSqlServerTableName,
} from './sqlserver.js';
import {
  buildMysqlCreateTableSQL,
  buildMysqlInsertSQL,
  buildMysqlSelectSQL,
  normalizeTableName as normalizeMysqlTableName,
} from './mysql.js';
import {
  buildOracleCreateTableSQL,
  buildOracleInsertSQL,
  buildOracleSelectSQL,
  geometryToSdo,
  normalizeOracleTableName,
  sdoToGeometry,
  type SdoGeometry,
} from './oracle.js';
import {
  defaultDbNameFromUri,
  dropMongoCollection,
  exportMongoCollection,
  importMongoCollection,
  parseMongoTarget,
} from './mongodb.js';
import {
  inferDatabaseOutputPathFromTable,
  inferDatabaseTableNameFromPath,
} from './naming.js';

export type DatabaseKind = 'postgresql' | 'sqlserver' | 'mongodb' | 'mysql' | 'mariadb' | 'oracle';

export const DATABASE_CONNECTION_ENV: Record<DatabaseKind, string> = {
  postgresql: 'GIS_READ_PG_CONNECTION',
  sqlserver: 'GIS_READ_MSSQL_CONNECTION',
  mongodb: 'GIS_READ_MONGO_CONNECTION',
  mysql: 'GIS_READ_MYSQL_CONNECTION',
  mariadb: 'GIS_READ_MARIADB_CONNECTION',
  oracle: 'GIS_READ_ORACLE_CONNECTION',
};

/** Accept friendly aliases and normalize case for CLI `--db` values. */
export function normalizeDatabaseKind(db: string): DatabaseKind {
  const value = db.trim().toLowerCase();
  if (value === 'postgresql' || value === 'postgres' || value === 'pg') return 'postgresql';
  if (value === 'sqlserver' || value === 'mssql') return 'sqlserver';
  if (value === 'mongodb' || value === 'mongo') return 'mongodb';
  if (value === 'mysql') return 'mysql';
  if (value === 'mariadb') return 'mariadb';
  if (value === 'oracle') return 'oracle';
  throw new Error(`Unsupported database "${db}". Use postgresql, sqlserver, mongodb, mysql, mariadb, or oracle.`);
}

/** Node.js refuses TLS SNI with a literal IP address; disable TLS for those hosts. */
export function prepareSqlServerConnection(connection: string): string {
  const match = /Server\s*=\s*([^;]+)/i.exec(connection);
  if (!match) return connection;
  const server = match[1].trim().replace(/\\/g, '');
  const isIp = /^\d{1,3}(?:\.\d{1,3}){3}(?:,\d+)?$/.test(server);
  if (!isIp || /Encrypt\s*=/i.test(connection)) return connection;
  return `${connection.replace(/;+\s*$/, '')};Encrypt=false`;
}

export interface DatabaseConnectionOptions {
  db: DatabaseKind;
  connection?: string;
}

export interface DatabaseImportOptions extends DatabaseConnectionOptions {
  table?: string;
  geomColumn?: string;
  srid?: number;
  fromCrs?: string;
  toCrs?: string;
  /** MongoDB only: explicit database name. Overrides the database inferred from the connection URI. */
  dbName?: string;
  /** MongoDB only: if true, drop the target collection before insert (default false). */
  drop?: boolean;
}

export interface DatabaseExportOptions extends DatabaseConnectionOptions {
  table: string;
  outputPath?: string;
  outputFormat?: Format;
  geomColumn?: string;
  where?: string;
  /** MongoDB only: explicit database name. */
  dbName?: string;
}

export interface DatabaseTransferSummary {
  db: DatabaseKind;
  table: string;
  featureCount: number;
  geomColumn: string;
  srid?: number;
  outputPath?: string;
}

type DbRow = Record<string, unknown>;

interface DatabaseReadRowsResult {
  rows: DbRow[];
  geomColumn: string;
}

export async function importFileToDatabase(inputPath: string, options: DatabaseImportOptions): Promise<DatabaseTransferSummary> {
  const table = options.table ?? inferDatabaseTableNameFromPath(inputPath);
  const result = parseFile(inputPath);
  return writeDatabaseTable(result, {
    ...options,
    table,
  });
}

export async function exportDatabaseTable(options: DatabaseExportOptions): Promise<DatabaseTransferSummary> {
  const outputPath = options.outputPath ?? inferDatabaseOutputPathFromTable(options.table);
  const format = options.outputFormat ?? detectFormat(outputPath);
  if (!format || format === 'unknown') throw new Error(`Cannot determine output format for: ${outputPath}`);
  const result = await readDatabaseTable(options);
  await writeFile(result, outputPath, format);
  return {
    db: options.db,
    table: options.table,
    featureCount: result.features.length,
    geomColumn: String(result.meta?.geomColumn ?? options.geomColumn ?? 'geom'),
    outputPath,
  };
}

export async function writeDatabaseTable(result: ParseResult, options: DatabaseImportOptions & { table: string }): Promise<DatabaseTransferSummary> {
  const geomColumn = options.geomColumn ?? 'geom';
  const srid = options.srid ?? 4326;
  const features = cloneFeatures(result.features);
  const sourceCrs = options.fromCrs ?? result.crs?.properties.name ?? 'WGS84';
  if (options.toCrs && sourceCrs !== options.toCrs) transformFeatures(features as any, sourceCrs, options.toCrs);
  const columns = inferDatabaseColumns(features);
  const connection = resolveConnection(options);

  if (options.db === 'postgresql') {
    await writePostgresTable(connection, options.table, columns, geomColumn, srid, features);
    return { db: options.db, table: options.table, featureCount: features.length, geomColumn, srid };
  }
  if (options.db === 'sqlserver') {
    await writeSqlServerTable(connection, options.table, columns, geomColumn, srid, features);
    return { db: options.db, table: options.table, featureCount: features.length, geomColumn, srid };
  }
  if (options.db === 'mysql' || options.db === 'mariadb') {
    await writeMysqlTable(connection, options.table, columns, geomColumn, srid, features);
    return { db: options.db, table: options.table, featureCount: features.length, geomColumn, srid };
  }
  if (options.db === 'oracle') {
    const oracleGeomColumn = geomColumn.toUpperCase();
    await writeOracleTable(connection, options.table, columns, oracleGeomColumn, srid, features);
    return { db: options.db, table: options.table, featureCount: features.length, geomColumn: oracleGeomColumn, srid };
  }
  // MongoDB: store as GeoJSON documents, no WKB / SRS concept.
  const target = parseMongoTarget(options.table, options.dbName ?? defaultDbNameFromUri(connection));
  if (options.drop) await dropMongoCollection(connection, target);
  const { inserted } = await importMongoCollection(connection, target, features);
  return { db: options.db, table: options.table, featureCount: inserted, geomColumn: 'geometry' };
}

export async function readDatabaseTable(options: DatabaseExportOptions): Promise<ParseResult> {
  const connection = resolveConnection(options);
  if (options.db === 'mongodb') {
    const target = parseMongoTarget(options.table, options.dbName ?? defaultDbNameFromUri(connection));
    return exportMongoCollection(connection, target);
  }
  let result: DatabaseReadRowsResult;
  if (options.db === 'postgresql') {
    result = await readPostgresRows(connection, options.table, options.geomColumn, options.where);
  } else if (options.db === 'sqlserver') {
    result = await readSqlServerRows(connection, options.table, options.geomColumn, options.where);
  } else if (options.db === 'mysql' || options.db === 'mariadb') {
    result = await readMysqlRows(connection, options.table, options.geomColumn, options.where);
  } else {
    result = await readOracleRows(connection, options.table, options.geomColumn, options.where);
  }
  return {
    name: options.table.replace(/^.*\./, ''),
    features: result.rows.map(rowToFeature),
    crs: { type: 'name', properties: { name: 'EPSG:4326' } },
    meta: { source: options.db, table: options.table, geomColumn: result.geomColumn },
  };
}

function resolveConnection(options: DatabaseConnectionOptions): string {
  const envName = DATABASE_CONNECTION_ENV[options.db];
  const connection = options.connection || process.env[envName];
  if (!connection) {
    throw new Error(`Database connection is required. Pass --connection or set ${envName}.`);
  }
  return connection;
}

// --- PostgreSQL -------------------------------------------------------------

async function hasPostgis(client: any): Promise<boolean> {
  const result = await client.query("SELECT 1 AS ok FROM pg_type WHERE typname IN ('geometry', 'geography') LIMIT 1");
  return result.rows.length > 0;
}

async function writePostgresTable(connection: string, tableName: string, columns: DatabaseColumn[], geomColumn: string, srid: number, features: Feature[]): Promise<void> {
  const pg = await importOptional('pg', 'PostgreSQL support requires the "pg" package. Run npm install first.');
  const client = new pg.Client({ connectionString: connection });
  const table = normalizePostgresTableName(tableName);
  await client.connect();
  try {
    await client.query('BEGIN');
    const postgis = await hasPostgis(client);
    if (postgis) {
      await client.query(buildPostgresCreateTableSQL(table, columns, geomColumn));
      const insertSQL = buildPostgresInsertSQL(table, columns, geomColumn, srid);
      for (const feature of features) {
        await client.query(insertSQL, [...columns.map((column) => normalizeValue(feature.properties?.[column.sourceName])), geometryToWkb(feature)]);
      }
    } else {
      // Plain PostgreSQL fallback: geometry is stored as GeoJSON text.
      await client.query(buildPostgresTextCreateTableSQL(table, columns, geomColumn));
      const insertSQL = buildPostgresTextInsertSQL(table, columns, geomColumn);
      for (const feature of features) {
        const geometryText = feature.geometry ? JSON.stringify(feature.geometry) : null;
        await client.query(insertSQL, [...columns.map((column) => normalizeValue(feature.properties?.[column.sourceName])), geometryText]);
      }
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    await client.end();
  }
}

async function readPostgresRows(connection: string, tableName: string, requestedGeomColumn?: string, where?: string): Promise<DatabaseReadRowsResult> {
  const pg = await importOptional('pg', 'PostgreSQL support requires the "pg" package. Run npm install first.');
  const client = new pg.Client({ connectionString: connection });
  const table = normalizePostgresTableName(tableName);
  await client.connect();
  try {
    const columnRows = await client.query(
      'SELECT column_name, udt_name FROM information_schema.columns WHERE table_name = $1 AND ($2::text IS NULL OR table_schema = $2) ORDER BY ordinal_position',
      [table.table, table.schema ?? null],
    );
    const spatial = columnRows.rows
      .filter((row: { udt_name: string }) => row.udt_name === 'geometry' || row.udt_name === 'geography')
      .map((row: { column_name: string }) => row.column_name);
    const text = columnRows.rows
      .filter((row: { column_name: string; udt_name: string }) => /geo/i.test(row.column_name) && row.udt_name !== 'geometry' && row.udt_name !== 'geography')
      .map((row: { column_name: string }) => row.column_name);

    let geomColumn: string;
    let mode: 'wkb' | 'geojson';
    if (requestedGeomColumn) {
      const spatialMatch = spatial.find((name: string) => name.toLowerCase() === requestedGeomColumn.toLowerCase());
      const textMatch = text.find((name: string) => name.toLowerCase() === requestedGeomColumn.toLowerCase());
      if (spatialMatch) { geomColumn = spatialMatch; mode = 'wkb'; }
      else if (textMatch) { geomColumn = textMatch; mode = 'geojson'; }
      else throw new Error(`Geometry column "${requestedGeomColumn}" was not found in ${tableName}.`);
    } else if (spatial.length === 1) { geomColumn = spatial[0]; mode = 'wkb'; }
    else if (spatial.length > 1) {
      throw new Error(`Multiple geometry or geography columns found in ${tableName}: ${spatial.join(', ')}. Pass --geom-column <name> to choose one.`);
    } else if (text.length === 1) { geomColumn = text[0]; mode = 'geojson'; }
    else if (text.length > 1) {
      throw new Error(`Multiple GeoJSON text columns found in ${tableName}: ${text.join(', ')}. Pass --geom-column <name> to choose one.`);
    } else {
      throw new Error(`No geometry or geography column found in ${tableName}. Pass --geom-column if the spatial column uses an unsupported database type.`);
    }

    const columns = columnRows.rows
      .map((row: { column_name: string }) => row.column_name)
      .filter((name: string) => name.toLowerCase() !== geomColumn.toLowerCase());
    const sql = mode === 'wkb'
      ? buildPostgresSelectSQL(table, columns, geomColumn, where)
      : buildPostgresTextSelectSQL(table, columns, geomColumn, where);
    const rows = await client.query(sql);
    return { rows: rows.rows, geomColumn };
  } finally {
    await client.end();
  }
}

// --- SQL Server -------------------------------------------------------------

async function writeSqlServerTable(connection: string, tableName: string, columns: DatabaseColumn[], geomColumn: string, srid: number, features: Feature[]): Promise<void> {
  const mssql = normalizeMssqlModule(await importOptional('mssql', 'SQL Server support requires the "mssql" package. Run npm install first.'));
  const pool = await connectSqlServer(mssql, connection);
  const table = normalizeSqlServerTableName(tableName);
  const transaction = new mssql.Transaction(pool);
  await transaction.begin();
  try {
    await new mssql.Request(transaction).query(buildSqlServerCreateTableSQL(table, columns, geomColumn));
    const insertSQL = buildSqlServerInsertSQL(table, columns, geomColumn, srid);
    for (const feature of features) {
      const request = new mssql.Request(transaction);
      for (const column of columns) request.input(column.name, normalizeValue(feature.properties?.[column.sourceName]));
      request.input(geomColumn, mssql.VarBinary, geometryToWkb(feature));
      await request.query(insertSQL);
    }
    await transaction.commit();
  } catch (error) {
    await transaction.rollback().catch(() => undefined);
    throw error;
  } finally {
    await pool.close();
  }
}

async function readSqlServerRows(connection: string, tableName: string, requestedGeomColumn?: string, where?: string): Promise<DatabaseReadRowsResult> {
  const mssql = normalizeMssqlModule(await importOptional('mssql', 'SQL Server support requires the "mssql" package. Run npm install first.'));
  const pool = await connectSqlServer(mssql, connection);
  const table = normalizeSqlServerTableName(tableName);
  try {
    const columnsResult = await pool.request()
      .input('table', table.table)
      .input('schema', table.schema ?? 'dbo')
      .query('SELECT COLUMN_NAME, DATA_TYPE FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = @table AND TABLE_SCHEMA = @schema ORDER BY ORDINAL_POSITION');
    const geomColumn = resolveDatabaseGeometryColumn(
      requestedGeomColumn,
      columnsResult.recordset
        .filter((row: { DATA_TYPE: string }) => row.DATA_TYPE === 'geometry' || row.DATA_TYPE === 'geography')
        .map((row: { COLUMN_NAME: string }) => row.COLUMN_NAME),
      tableName,
    );
    const columns = columnsResult.recordset
      .map((row: { COLUMN_NAME: string }) => row.COLUMN_NAME)
      .filter((name: string) => name.toLowerCase() !== geomColumn.toLowerCase());
    const result = await pool.request().query(buildSqlServerSelectSQL(table, columns, geomColumn, where));
    return { rows: result.recordset, geomColumn };
  } finally {
    await pool.close();
  }
}

// --- MySQL / MariaDB --------------------------------------------------------

interface MysqlConnectionConfig {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
}

function parseMysqlConnection(connection: string): MysqlConnectionConfig {
  const url = new URL(connection);
  return {
    host: decodeURIComponent(url.hostname),
    port: Number(url.port) || 3306,
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: decodeURIComponent(url.pathname.replace(/^\//, '')),
  };
}

async function writeMysqlTable(connection: string, tableName: string, columns: DatabaseColumn[], geomColumn: string, srid: number, features: Feature[]): Promise<void> {
  const mysql = await importOptional('mysql2/promise', 'MySQL support requires the "mysql2" package. Run npm install first.');
  const config = parseMysqlConnection(connection);
  const conn = await mysql.createConnection(config);
  const table = normalizeMysqlTableName(tableName);
  try {
    await conn.query(buildMysqlCreateTableSQL(table, columns, geomColumn));
    const insertSQL = buildMysqlInsertSQL(table, columns, geomColumn, srid);
    for (const feature of features) {
      const values = columns.map((column) => normalizeValue(feature.properties?.[column.sourceName]));
      // MySQL's geographic SRIDs use lat/lon axis order (EPSG:4326), unlike
      // the GeoJSON lon/lat order used by the other backends.
      const geometry = srid === 4326 && feature.geometry
        ? { ...feature.geometry, coordinates: swapCoordinates(feature.geometry.coordinates) }
        : feature.geometry;
      values.push(geometry ? encodeWKB(geometry) : null);
      await conn.execute(insertSQL, values);
    }
  } finally {
    await conn.end();
  }
}

async function readMysqlRows(connection: string, tableName: string, requestedGeomColumn?: string, where?: string): Promise<DatabaseReadRowsResult> {
  const mysql = await importOptional('mysql2/promise', 'MySQL support requires the "mysql2" package. Run npm install first.');
  const config = parseMysqlConnection(connection);
  const conn = await mysql.createConnection(config);
  const table = normalizeMysqlTableName(tableName);
  try {
    const schema = table.schema ?? config.database;
    const [columnRows] = await conn.query(
      'SELECT COLUMN_NAME, DATA_TYPE FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION',
      [schema, table.table],
    );
    const candidates = (columnRows as Array<{ COLUMN_NAME: string; DATA_TYPE: string }>)
      .filter((row) => row.DATA_TYPE === 'geometry')
      .map((row) => row.COLUMN_NAME);
    const geomColumn = resolveDatabaseGeometryColumn(requestedGeomColumn, candidates, tableName);
    const columns = (columnRows as Array<{ COLUMN_NAME: string }>)
      .map((row) => row.COLUMN_NAME)
      .filter((name) => name.toLowerCase() !== geomColumn.toLowerCase());
    const [rows] = await conn.query(buildMysqlSelectSQL(table, columns, geomColumn, where));
    const [sridRows] = await conn.query('SELECT ST_SRID(??) AS srid FROM ??.?? LIMIT 1', [geomColumn, schema, table.table]);
    const srid = Number((sridRows as Array<{ srid: number }>)[0]?.srid ?? 0);
    if (srid === 4326) {
      for (const row of rows as DbRow[]) {
        const wkb = row.__geom_wkb;
        if (wkb) row.__geom_wkb = encodeWKB(swapCoordinates(decodeWKB(Buffer.from(wkb as Uint8Array))));
      }
    }
    return { rows: rows as DbRow[], geomColumn };
  } finally {
    await conn.end();
  }
}

// --- Oracle -----------------------------------------------------------------

interface OracleConnectionConfig {
  user: string;
  password: string;
  connectString: string;
}

function parseOracleConnection(connection: string): OracleConnectionConfig {
  const match = /^([^/]+)\/([^@]+)@\/\/(.+)$/.exec(connection.trim());
  if (!match) throw new Error(`Invalid Oracle connection string: ${connection}`);
  return { user: match[1], password: match[2], connectString: match[3] };
}

async function writeOracleTable(connection: string, tableName: string, columns: DatabaseColumn[], geomColumn: string, srid: number, features: Feature[]): Promise<void> {
  const oracledb = await importOptional('oracledb', 'Oracle support requires the "oracledb" package. Run npm install first.');
  const config = parseOracleConnection(connection);
  const conn = await oracledb.getConnection(config);
  const table = normalizeOracleTableName(tableName);
  try {
    await conn.execute(buildOracleCreateTableSQL(table, columns, geomColumn));
    const objectType = await conn.getDbObjectClass('MDSYS.SDO_GEOMETRY');
    const insertSQL = buildOracleInsertSQL(table, columns, geomColumn);
    for (const feature of features) {
      const binds: unknown[] = columns.map((column) => normalizeOracleValue(feature.properties?.[column.sourceName]));
      if (feature.geometry) {
        const sdo = geometryToSdo(feature.geometry, srid);
        const obj = new objectType();
        obj.SDO_GTYPE = sdo.SDO_GTYPE;
        obj.SDO_SRID = sdo.SDO_SRID;
        obj.SDO_POINT = sdo.SDO_POINT;
        obj.SDO_ELEM_INFO = sdo.SDO_ELEM_INFO;
        obj.SDO_ORDINATES = sdo.SDO_ORDINATES;
        binds.push(obj);
      } else {
        binds.push(null);
      }
      await conn.execute(insertSQL, binds);
    }
    await conn.commit();
  } catch (error) {
    await conn.rollback().catch(() => undefined);
    throw error;
  } finally {
    await conn.close();
  }
}

async function readOracleRows(connection: string, tableName: string, requestedGeomColumn?: string, where?: string): Promise<DatabaseReadRowsResult> {
  const oracledb = await importOptional('oracledb', 'Oracle support requires the "oracledb" package. Run npm install first.');
  // CLOB columns are LOB objects by default; fetch them as strings so JSON
  // output stays serializable (the pre-existing sample tables use CLOB attrs).
  oracledb.fetchAsString = [oracledb.CLOB, oracledb.NCLOB].filter(Boolean);
  const config = parseOracleConnection(connection);
  const conn = await oracledb.getConnection(config);
  const table = normalizeOracleTableName(tableName);
  const owner = table.schema ?? config.user.toUpperCase();
  try {
    const columnResult = await conn.execute(
      'SELECT COLUMN_NAME, DATA_TYPE FROM ALL_TAB_COLUMNS WHERE OWNER = :1 AND TABLE_NAME = :2 ORDER BY COLUMN_ID',
      [owner, table.table],
      { outFormat: oracledb.OUT_FORMAT_OBJECT },
    );
    const allColumns = (columnResult.rows as Array<{ COLUMN_NAME: string; DATA_TYPE: string }>);
    const candidates = allColumns
      .filter((row) => row.DATA_TYPE === 'SDO_GEOMETRY')
      .map((row) => row.COLUMN_NAME);
    const geomColumn = resolveDatabaseGeometryColumn(requestedGeomColumn, candidates, tableName);
    const columns = allColumns
      .map((row) => row.COLUMN_NAME)
      .filter((name) => name.toLowerCase() !== geomColumn.toLowerCase());
    const result = await conn.execute(
      buildOracleSelectSQL(table, columns, geomColumn, where),
      [],
      { outFormat: oracledb.OUT_FORMAT_OBJECT },
    );
    return { rows: result.rows as DbRow[], geomColumn };
  } finally {
    await conn.close();
  }
}

function normalizeOracleValue(value: unknown): unknown {
  if (typeof value === 'boolean') return value ? 1 : 0;
  return normalizeValue(value);
}

// --- Shared helpers ---------------------------------------------------------

async function importOptional(name: string, message: string): Promise<any> {
  try {
    const mod = await import(name);
    // When a CJS module is loaded via dynamic import() from a bundled CJS
    // file, Node wraps the original exports under `default` and/or
    // `module.exports`. Unwrap so callers can use e.g. `pg.Client` directly.
    if (mod && typeof mod === 'object') {
      if ('module.exports' in mod && typeof mod['module.exports'] === 'object') return mod['module.exports'];
      if ('default' in mod && typeof mod.default === 'object') return mod.default;
    }
    return mod;
  } catch (error) {
    if ((error as { code?: string }).code === 'ERR_MODULE_NOT_FOUND') throw new Error(message);
    throw error;
  }
}

export function normalizeMssqlModule(moduleValue: any): any {
  const candidate = typeof moduleValue?.connect === 'function'
    ? moduleValue
    : typeof moduleValue?.default?.connect === 'function'
      ? moduleValue.default
      : typeof moduleValue?.['module.exports']?.connect === 'function'
        ? moduleValue['module.exports']
        : null;
  if (!candidate) throw new Error('mssql package did not expose connect().');
  return candidate;
}

async function connectSqlServer(mssql: any, connection: string): Promise<any> {
  try {
    return await mssql.connect(prepareSqlServerConnection(connection));
  } catch (error) {
    throw wrapSqlServerConnectionError(error);
  }
}

export function wrapSqlServerConnectionError(error: unknown): Error {
  if (!(error instanceof Error)) return new Error(String(error));
  if (/ssl_choose_client_version|unsupported protocol|ServerName to an IP address/i.test(error.message)) {
    error.message = `${error.message}\nSQL Server TLS handshake failed. If this is an older SQL Server that does not support the TLS version required by Node.js, either enable TLS 1.2 on the server or add Encrypt=false to the SQL Server connection string for a trusted internal network.`;
  }
  return error;
}

export function resolveDatabaseGeometryColumn(requested: string | undefined, candidates: string[], tableName: string): string {
  if (requested) {
    const match = candidates.find((column) => column.toLowerCase() === requested.toLowerCase());
    if (match) return match;
    throw new Error(`Geometry column "${requested}" was not found in ${tableName}. Available geometry/geography columns: ${candidates.join(', ') || '(none)'}.`);
  }
  if (candidates.length === 1) return candidates[0];
  if (candidates.length === 0) throw new Error(`No geometry or geography column found in ${tableName}. Pass --geom-column if the spatial column uses an unsupported database type.`);
  throw new Error(`Multiple geometry or geography columns found in ${tableName}: ${candidates.join(', ')}. Pass --geom-column <name> to choose one.`);
}

function cloneFeatures(features: Feature[]): Feature[] {
  return features.map((feature) => ({
    ...feature,
    properties: { ...(feature.properties ?? {}) },
    geometry: feature.geometry ? JSON.parse(JSON.stringify(feature.geometry)) : null,
  }));
}

function normalizeValue(value: unknown): unknown {
  if (value === undefined) return null;
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value;
  return JSON.stringify(value);
}

function geometryToWkb(feature: Feature): Buffer | null {
  return feature.geometry ? encodeWKB(feature.geometry) : null;
}

/** Recursively swap [lon, lat] <-> [lat, lon] in any GeoJSON coordinates. */
function swapCoordinates(value: any): any {
  if (!Array.isArray(value)) return value;
  if (typeof value[0] === 'number' && typeof value[1] === 'number') {
    return [value[1], value[0], ...value.slice(2)];
  }
  return value.map(swapCoordinates);
}

function rowToFeature(row: DbRow): Feature {
  const properties: Record<string, unknown> = {};
  let geometry: any = null;
  for (const [key, value] of Object.entries(row)) {
    if (key === '__geom_wkb') geometry = value ? decodeWKB(Buffer.from(value as Uint8Array)) : null;
    else if (key === '__geom_geojson') geometry = typeof value === 'string' ? JSON.parse(value) : value;
    else if (key === '__geom_sdo') geometry = value ? sdoToGeometry(value as SdoGeometry) : null;
    else properties[key] = value;
  }
  return { type: 'Feature', properties, geometry };
}

export { encodeWKB, decodeWKB } from './wkb.js';
export { inferDatabaseColumns } from './schema.js';
export {
  inferDatabaseOutputPathFromTable,
  inferDatabaseTableNameFromPath,
  validateDatabaseIdentifier,
  validateDatabaseTableName,
} from './naming.js';

import type { DatabaseColumn } from './schema.js';
import { normalizeTableName, validateDatabaseIdentifier, type DatabaseTableName } from './naming.js';

export { normalizeTableName, type DatabaseTableName } from './naming.js';

/** SQL builders shared by the MySQL and MariaDB backends. */
export function buildMysqlCreateTableSQL(table: DatabaseTableName, columns: DatabaseColumn[], geomColumn: string): string {
  const attrs = columns.map((column) => `${quote(column.name)} ${mysqlType(column.type)}`);
  return `CREATE TABLE IF NOT EXISTS ${quoteTable(table)} (${['`id` BIGINT AUTO_INCREMENT PRIMARY KEY', ...attrs, `${quote(geomColumn)} GEOMETRY NOT NULL`].join(', ')})`;
}

export function buildMysqlInsertSQL(table: DatabaseTableName, columns: DatabaseColumn[], geomColumn: string, srid: number): string {
  const names = [...columns.map((column) => quote(column.name)), quote(geomColumn)];
  const values = columns.map(() => '?');
  values.push(`ST_GeomFromWKB(?, ${srid})`);
  return `INSERT INTO ${quoteTable(table)} (${names.join(', ')}) VALUES (${values.join(', ')})`;
}

export function buildMysqlSelectSQL(table: DatabaseTableName, columns: string[], geomColumn: string, where?: string): string {
  const attrs = columns.map(quote);
  const sql = `SELECT ${[...attrs, `ST_AsBinary(${quote(geomColumn)}) AS \`__geom_wkb\``].join(', ')} FROM ${quoteTable(table)}`;
  return where ? `${sql} WHERE ${where}` : sql;
}

function mysqlType(type: DatabaseColumn['type']): string {
  if (type === 'double') return 'DOUBLE';
  if (type === 'boolean') return 'TINYINT(1)';
  if (type === 'json') return 'LONGTEXT';
  return 'VARCHAR(2000)';
}

function quoteTable(table: DatabaseTableName): string {
  return table.schema ? `${quote(table.schema)}.${quote(table.table)}` : quote(table.table);
}

function quote(name: string): string {
  validateDatabaseIdentifier(name);
  return `\`${name.replace(/`/g, '``')}\``;
}

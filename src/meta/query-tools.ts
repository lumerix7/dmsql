/**
 * Query-buffer meta commands shared by runner and REPL:
 * - \gset: execute one query and store its single row into psql-style variables
 * - \gdesc: show the result column metadata for one query
 */

import { runStatement } from '../core/query-engine';
import type { Connection } from '../core/connection';
import type { ColumnMeta, QueryResult, Row } from '../core/types';
import { cellToString } from '../render/value';
import { isValidVarName, type VarStore } from '../core/vars';

export function isQueryToolCommand(line: string): boolean {
  return /^\s*\\g(set|desc)\b/i.test(line);
}

export function parseQueryTool(input: string): { cmd: 'gset' | 'gdesc'; arg?: string } {
  const body = input.trim().replace(/^\\/, '');
  const m = body.match(/^(gset|gdesc)\b\s*([\s\S]*)$/i);
  if (!m) throw new Error(`not a query tool command: ${input}`);
  return { cmd: m[1].toLowerCase() as 'gset' | 'gdesc', arg: m[2].trim() || undefined };
}

export async function runGset(
  conn: Connection,
  sql: string,
  vars: VarStore,
  prefix = '',
  autoCommit = true
): Promise<string> {
  const result = await runStatement(conn, sql, [], undefined, autoCommit, true);
  if (result.kind !== 'query') throw new Error('\\gset expects a query result');

  const rows: Row[] = [];
  for await (const row of result.rows) {
    rows.push(row);
    if (rows.length > 1) break;
  }
  if (rows.length === 0) throw new Error('\\gset: query returned no rows');
  if (rows.length > 1) throw new Error('\\gset: query returned more than one row');

  const row = rows[0];
  let n = 0;
  for (const col of result.columns) {
    const name = `${prefix}${col.name}`;
    if (!isValidVarName(name)) throw new Error(`\\gset: invalid variable name: ${name}`);
    const value = cellToString(row[col.name]);
    if (value === null) vars.delete(name);
    else vars.set(name, value);
    n++;
  }
  return `set ${n} variable(s)`;
}

export async function describeQuery(conn: Connection, sql: string, autoCommit = true): Promise<QueryResult> {
  const wrapped = `SELECT * FROM (${sql}) DMSQL_GDESC WHERE 1 = 0`;
  const result = await runStatement(conn, wrapped, [], undefined, autoCommit, true);
  if (result.kind !== 'query') throw new Error('\\gdesc expects a query result');

  const columns = result.columns;
  // WHERE 1=0 yields no rows, but the resultSet is opened eagerly; drain it so its
  // generator's finally runs and closes the cursor (otherwise \gdesc leaks cursors).
  for await (const row of result.rows) {
    void row;
    break;
  }

  const rows = columns.map((col) => ({
    Column: col.name,
    Type: formatType(col),
    Nullable: col.nullable === false ? 'not null' : '',
  }));

  return {
    kind: 'query',
    columns: [{ name: 'Column' }, { name: 'Type' }, { name: 'Nullable' }],
    rows: toAsyncRows(rows),
  };
}

function formatType(col: ColumnMeta): string {
  const t = (col.dbTypeName ?? '').toUpperCase();
  if (!t) return '';
  if (/^(CHAR|VARCHAR|VARCHAR2|CHARACTER)$/.test(t) && col.precision) {
    return `${t}(${col.precision})`;
  }
  if (/^(NUMBER|NUMERIC|DECIMAL|DEC)$/.test(t) && col.precision) {
    return `${t}(${col.precision},${col.scale ?? 0})`;
  }
  return t;
}

async function* toAsyncRows(rows: Row[]): AsyncIterable<Row> {
  for (const row of rows) yield row;
}

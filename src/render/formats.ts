/**
 * csv / tsv / json 输出（脚本 / 导出友好，可随游标增量输出）
 */

import type { ColumnMeta, RenderOptions, Row } from '../core/types';
import { cellToString } from './value';

/** CSV（RFC4180 转义） */
export async function renderCsv(
  columns: ColumnMeta[],
  rows: AsyncIterable<Row>,
  opts: RenderOptions,
  out: NodeJS.WritableStream
): Promise<number> {
  const colNames = columns.map((c) => c.name);
  if (!opts.tuplesOnly) {
    out.write(colNames.map(escapeCsv).join(',') + '\n');
  }
  let count = 0;
  for await (const row of rows) {
    const line = colNames
      .map((name) => {
        const s = cellToString(row[name]);
        return s === null ? '' : escapeCsv(s);
      })
      .join(',');
    out.write(line + '\n');
    count++;
  }
  return count;
}

/** TSV（制表符替换为空格） */
export async function renderTsv(
  columns: ColumnMeta[],
  rows: AsyncIterable<Row>,
  opts: RenderOptions,
  out: NodeJS.WritableStream
): Promise<number> {
  const colNames = columns.map((c) => c.name);
  if (!opts.tuplesOnly) {
    out.write(colNames.join('\t') + '\n');
  }
  let count = 0;
  for await (const row of rows) {
    const line = colNames
      .map((name) => {
        const s = cellToString(row[name]);
        return s === null ? '' : s.replace(/\t/g, ' ').replace(/\n/g, ' ');
      })
      .join('\t');
    out.write(line + '\n');
    count++;
  }
  return count;
}

/** JSON：行对象数组（保留 null） */
export async function renderJson(
  columns: ColumnMeta[],
  rows: AsyncIterable<Row>,
  _opts: RenderOptions,
  out: NodeJS.WritableStream
): Promise<number> {
  const colNames = columns.map((c) => c.name);
  const arr: Record<string, string | null>[] = [];
  for await (const row of rows) {
    const obj: Record<string, string | null> = {};
    for (const name of colNames) {
      obj[name] = cellToString(row[name]);
    }
    arr.push(obj);
  }
  out.write(JSON.stringify(arr, null, 2) + '\n');
  return arr.length;
}

function escapeCsv(field: string): string {
  if (/[",\n\r]/.test(field)) {
    return `"${field.replace(/"/g, '""')}"`;
  }
  return field;
}

/**
 * \copy —— 客户端导入/导出（对齐 psql \copy）
 *
 *   \copy <table>      to   <file> [csv|tsv] [header]
 *   \copy (<query>)    to   <file> [csv|tsv] [header]
 *   \copy <table>      from <file> [csv|tsv] [header]
 *
 * 与服务端 COPY 不同，文件读写发生在客户端。
 */

import fs from 'fs';
import { Connection } from '../core/connection';
import { runStatement } from '../core/query-engine';
import { renderCsv, renderTsv } from '../render/formats';
import type { RenderOptions } from '../core/types';

export interface CopySpec {
  direction: 'to' | 'from';
  /** 表名，或 (查询) */
  source: string;
  file: string;
  format: 'csv' | 'tsv';
  header: boolean;
}

export function isCopyCommand(input: string): boolean {
  return /^\s*\\copy\b/i.test(input);
}

/** 解析 \copy 命令（纯函数，便于测试）。input 含前导 \copy。 */
export function parseCopy(input: string): CopySpec {
  let s = input.trim().replace(/^\\copy\b/i, '').trim();

  // source：(query) 或 单个标识符
  let source: string;
  if (s.startsWith('(')) {
    const close = matchParen(s);
    if (close === -1) throw new Error('\\copy: unbalanced parentheses in query');
    source = s.slice(0, close + 1);
    s = s.slice(close + 1).trim();
  } else {
    const m = s.match(/^(\S+)\s*(.*)$/s);
    if (!m) throw new Error('\\copy: missing source');
    source = m[1];
    s = m[2].trim();
  }

  // 方向 to|from
  const dirMatch = s.match(/^(to|from)\b\s*(.*)$/is);
  if (!dirMatch) throw new Error('\\copy: expected "to" or "from"');
  const direction = dirMatch[1].toLowerCase() as 'to' | 'from';
  s = dirMatch[2].trim();

  // 文件（可加引号）
  const fileMatch = s.match(/^(?:"([^"]*)"|'([^']*)'|(\S+))\s*(.*)$/s);
  if (!fileMatch) throw new Error('\\copy: missing file path');
  const file = fileMatch[1] ?? fileMatch[2] ?? fileMatch[3];
  s = fileMatch[4].trim();

  // 可选项：csv|tsv、header
  let format: 'csv' | 'tsv' = 'csv';
  let header = false;
  for (const tok of s.split(/\s+/).filter(Boolean)) {
    const t = tok.toLowerCase();
    if (t === 'csv') format = 'csv';
    else if (t === 'tsv') format = 'tsv';
    else if (t === 'header') header = true;
    else throw new Error(`\\copy: unknown option "${tok}"`);
  }

  return { direction, source, file, format, header };
}

/** 执行 \copy，返回状态消息 */
export async function runCopy(
  conn: Connection,
  spec: CopySpec,
  render: RenderOptions,
  autoCommit = true
): Promise<string> {
  return spec.direction === 'to'
    ? copyTo(conn, spec, render)
    : copyFrom(conn, spec, autoCommit);
}

async function copyTo(conn: Connection, spec: CopySpec, render: RenderOptions): Promise<string> {
  const sql = spec.source.startsWith('(')
    ? spec.source.slice(1, -1)
    : `SELECT * FROM ${spec.source}`;
  const result = await runStatement(conn, sql);
  if (result.kind !== 'query') throw new Error('\\copy ... to expects a query/table');

  const out = fs.createWriteStream(spec.file);
  const opts: RenderOptions = { ...render, format: spec.format, tuplesOnly: !spec.header };
  const fn = spec.format === 'tsv' ? renderTsv : renderCsv;
  const n = await fn(result.columns, result.rows, opts, out);
  await new Promise<void>((resolve) => out.end(resolve));
  return `COPY ${n}`;
}

async function copyFrom(conn: Connection, spec: CopySpec, autoCommit: boolean): Promise<string> {
  if (spec.source.startsWith('(')) throw new Error('\\copy ... from requires a table, not a query');
  const text = fs.readFileSync(spec.file, 'utf8');
  const rows = spec.format === 'tsv' ? parseTsv(text) : parseCsv(text);

  let columns: string[] | undefined;
  let data = rows;
  if (spec.header && rows.length > 0) {
    columns = rows[0];
    data = rows.slice(1);
  }
  const colClause = columns ? ` (${columns.join(', ')})` : '';

  let n = 0;
  for (const row of data) {
    if (row.length === 1 && row[0] === '') continue; // 跳过空行
    const ph = row.map(() => '?').join(', ');
    await runStatement(conn, `INSERT INTO ${spec.source}${colClause} VALUES (${ph})`, row, undefined, autoCommit);
    n++;
  }
  return `COPY ${n}`;
}

/** 匹配最外层括号，返回 ) 的下标；-1 表示不匹配 */
function matchParen(s: string): number {
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '(') depth++;
    else if (s[i] === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** 极简 CSV 解析（RFC4180 子集：引号、""转义、逗号、CRLF），纯函数便于测试 */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let field = '';
  let row: string[] = [];
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += c;
    } else if (c === '"') {
      inQuotes = true;
    } else if (c === ',') {
      row.push(field); field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      rows.push(row); row = [];
    } else field += c;
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

export function parseTsv(text: string): string[][] {
  return text
    .split(/\r?\n/)
    .filter((l, i, a) => l !== '' || i < a.length - 1)
    .map((line) => line.split('\t'));
}

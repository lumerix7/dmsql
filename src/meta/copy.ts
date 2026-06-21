/**
 * \copy -- 客户端导入/导出 (对齐 psql \copy)
 *
 *   \copy <table>      to   <file|stdout> [csv|tsv] [header]
 *   \copy (<query>)    to   <file|stdout> [csv|tsv] [header]
 *   \copy <table>      from <file|stdin> [csv|tsv] [header]
 *
 * 与服务端 COPY 不同, 文件读写发生在客户端.
 */

import fs from 'fs';
import { Connection } from '../core/connection';
import { runStatement } from '../core/query-engine';
import { cellToString } from '../render/value';

export interface CopySpec {
  direction: 'to' | 'from';
  /** 表名, 或 (查询) */
  source: string;
  /** 显式列清单 (对齐 psql `\copy t (c1, c2) from ...`) ; 原样保留引号/大小写 */
  columns?: string[];
  file: string;
  format: 'csv' | 'tsv';
  header: boolean;
  /** 字段分隔符, 覆盖默认 (csv ',' / tsv '\t') ; 对齐 psql \copy delimiter */
  delimiter?: string;
  /** NULL 占位串: 导出时 NULL 写它, 导入时遇它转 NULL; 对齐 psql \copy null */
  nullStr?: string;
}

export interface CopyIO {
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  /** 内联 copy 数据 (脚本里 \copy from stdin 后续行到 \.; 优先于 stdin 流) */
  inlineData?: string;
}

export function isCopyCommand(input: string): boolean {
  return /^\s*\\copy\b/i.test(input);
}

/** 解析 \copy 命令 (纯函数, 便于测试) . input 含前导 \copy.  */
export function parseCopy(input: string): CopySpec {
  let s = input.trim().replace(/^\\copy\b/i, '').trim();

  // source: (query) 或 单个标识符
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

  // 可选列清单: table (c1, c2, ...) - 仅表 (非查询) 适用; 原样保留 (含引号)
  let columns: string[] | undefined;
  if (!source.startsWith('(') && s.startsWith('(')) {
    const close = matchParen(s);
    if (close === -1) throw new Error('\\copy: unbalanced parentheses in column list');
    columns = s
      .slice(1, close)
      .split(',')
      .map((c) => c.trim())
      .filter((c) => c.length > 0);
    s = s.slice(close + 1).trim();
  }

  // 方向 to|from
  const dirMatch = s.match(/^(to|from)\b\s*(.*)$/is);
  if (!dirMatch) throw new Error('\\copy: expected "to" or "from"');
  const direction = dirMatch[1].toLowerCase() as 'to' | 'from';
  s = dirMatch[2].trim();

  // 文件 (可加引号)
  const fileMatch = s.match(/^(?:"([^"]*)"|'([^']*)'|(\S+))\s*(.*)$/s);
  if (!fileMatch) throw new Error('\\copy: missing file path');
  const file = fileMatch[1] ?? fileMatch[2] ?? fileMatch[3];
  s = fileMatch[4].trim();

  // 可选项: csv|tsv, header, null '<s>', delimiter '<s>'
  let format: 'csv' | 'tsv' = 'csv';
  let header = false;
  let delimiter: string | undefined;
  let nullStr: string | undefined;
  while (s.length) {
    const wm = s.match(/^(\S+)\s*([\s\S]*)$/);
    if (!wm) break;
    const w = wm[1].toLowerCase();
    s = wm[2];
    if (w === 'csv') format = 'csv';
    else if (w === 'tsv') format = 'tsv';
    else if (w === 'header') header = true;
    else if (w === 'null' || w === 'delimiter') {
      const vm = s.match(/^(?:'([^']*)'|"([^"]*)"|(\S+))\s*([\s\S]*)$/);
      if (!vm) throw new Error(`\\copy: "${w}" requires a value`);
      const val = vm[1] ?? vm[2] ?? vm[3];
      s = vm[4];
      if (w === 'null') nullStr = val;
      else delimiter = val;
    } else throw new Error(`\\copy: unknown option "${wm[1]}"`);
  }

  // 分隔符必须是单个字符 (对齐 psql; 否则 CSV 解析无法按它切分, 会产生迷惑错误)
  if (delimiter !== undefined && [...delimiter].length !== 1) {
    throw new Error('\\copy: delimiter must be a single character');
  }

  return { direction, source, columns, file, format, header, delimiter, nullStr };
}

/** \copy 默认分隔符: csv ',' / tsv '\t'; spec.delimiter 覆盖 */
function copyDelim(spec: CopySpec): string {
  return spec.delimiter ?? (spec.format === 'tsv' ? '\t' : ',');
}

/** 执行 \copy, 返回状态消息 */
export async function runCopy(
  conn: Connection,
  spec: CopySpec,
  autoCommit = true,
  io: CopyIO = {}
): Promise<string> {
  return spec.direction === 'to'
    ? copyTo(conn, spec, io.stdout ?? process.stdout)
    : copyFrom(conn, spec, autoCommit, io.stdin ?? process.stdin, io.inlineData);
}

export function assertCopyAllowedInRepl(spec: CopySpec): void {
  if (spec.direction === 'from' && spec.file.toLowerCase() === 'stdin') {
    throw new Error(
      '\\copy ... from stdin needs inline data (data lines + \\.): run a script via -f or \\i, ' +
        'or use a file path in REPL; not supported when typed directly at the prompt'
    );
  }
}

async function copyTo(
  conn: Connection,
  spec: CopySpec,
  stdout: NodeJS.WritableStream
): Promise<string> {
  const sql = spec.source.startsWith('(')
    ? spec.source.slice(1, -1)
    : `SELECT * FROM ${spec.source}`;
  const result = await runStatement(conn, sql);
  if (result.kind !== 'query') throw new Error('\\copy ... to expects a query/table');

  const delim = copyDelim(spec);
  const nullStr = spec.nullStr ?? '';
  const colNames = result.columns.map((c) => c.name);
  // csv 用引号转义; tsv 把分隔符/换行替换为空格 (无引号)
  const esc =
    spec.format === 'tsv'
      ? (s: string): string => s.split(delim).join(' ').replace(/[\r\n]/g, ' ')
      : (s: string): string => csvEscape(s, delim);

  const toStdout = spec.file.toLowerCase() === 'stdout';
  const out = toStdout ? stdout : fs.createWriteStream(spec.file);
  if (spec.header) out.write(colNames.map(esc).join(delim) + '\n');
  let n = 0;
  for await (const row of result.rows) {
    const line = colNames
      .map((name) => {
        const s = cellToString(row[name]);
        return s === null ? nullStr : esc(s);
      })
      .join(delim);
    out.write(line + '\n');
    n++;
  }
  if (!toStdout) await new Promise<void>((resolve) => (out as fs.WriteStream).end(resolve));
  return `COPY ${n}`;
}

async function copyFrom(
  conn: Connection,
  spec: CopySpec,
  autoCommit: boolean,
  stdin: NodeJS.ReadableStream,
  inlineData?: string
): Promise<string> {
  if (spec.source.startsWith('(')) throw new Error('\\copy ... from requires a table, not a query');
  const delim = copyDelim(spec);
  // stdin 源: 优先用脚本内联数据 (\copy from stdin ... \.) , 否则读 stdin 流 (管道)
  const text =
    spec.file.toLowerCase() === 'stdin'
      ? (inlineData ?? (await readStream(stdin)))
      : fs.readFileSync(spec.file, 'utf8');
  const rows = spec.format === 'tsv' ? parseTsv(text, delim) : parseCsv(text, delim);

  // 列来源: 显式 \copy t (c1,c2) 优先; 否则 header 行; header 行无论如何都跳过
  let columns: string[] | undefined = spec.columns;
  let data = rows;
  if (spec.header && rows.length > 0) {
    if (!columns) columns = rows[0];
    data = rows.slice(1);
  }
  const colClause = columns ? ` (${columns.join(', ')})` : '';

  let n = 0;
  for (const row of data) {
    if (row.length === 1 && row[0] === '') continue; // 跳过空行
    // 指定 null 占位时, 匹配的单元格转 SQL NULL (绑定 null)
    const binds: unknown[] =
      spec.nullStr !== undefined ? row.map((v) => (v === spec.nullStr ? null : v)) : row;
    const ph = binds.map(() => '?').join(', ');
    await runStatement(conn, `INSERT INTO ${spec.source}${colClause} VALUES (${ph})`, binds, undefined, autoCommit);
    n++;
  }
  return `COPY ${n}`;
}

async function readStream(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** 匹配最外层括号, 返回 ) 的下标; -1 表示不匹配 */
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

/** CSV 字段转义: 含分隔符/引号/换行时加引号并把 " 转义为 "" */
export function csvEscape(field: string, delim: string): string {
  if (field.includes(delim) || /["\n\r]/.test(field)) {
    return `"${field.replace(/"/g, '""')}"`;
  }
  return field;
}

/** 极简 CSV 解析 (RFC4180 子集: 引号, ""转义, 分隔符, CRLF) , 纯函数便于测试. delim 默认 , */
export function parseCsv(text: string, delim = ','): string[][] {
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
    } else if (c === delim) {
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

export function parseTsv(text: string, delim = '\t'): string[][] {
  return text
    .split(/\r?\n/)
    .filter((l, i, a) => l !== '' || i < a.length - 1)
    .map((line) => line.split(delim));
}

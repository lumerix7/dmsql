/**
 * 元命令注册与分派（psql 反斜杠命令）
 *
 * M2：非交互模式（-c/-f）下支持字典查询类与 \conninfo / \? / \q。
 * 开关类（\timing \x \pset \c）为 REPL（M3）持久状态；\set / \unset 见 core/vars.ts（两路通用）。
 */

import type { ConnectionParams } from '../core/types';
import {
  parsePattern,
  listDatabases,
  listSchemas,
  listUsers,
  listTables,
  listViews,
  listIndexes,
  listFunctions,
  describeTable,
} from './catalog';

export interface MetaContext {
  params: ConnectionParams;
}

/** 元命令结果：跑一条查询并渲染 / 直接输出文本 / 停止执行 */
export type MetaResult =
  | { type: 'query'; sql: string }
  | { type: 'text'; text: string }
  | { type: 'quit' };

/** 行首是否为元命令 */
export function isMetaCommand(line: string): boolean {
  return line.trimStart().startsWith('\\');
}

/** 解析并分派一条元命令（含前导 \）。未知命令抛错。 */
export function runMeta(input: string, ctx: MetaContext): MetaResult {
  const body = input.trim().replace(/^\\/, '');
  const parts = body.split(/\s+/);
  let cmd = parts[0] ?? '';
  const arg = parts.slice(1).join(' ').trim() || undefined;

  // 处理 + 详细标记，如 \d+ \dt+
  let verbose = false;
  if (cmd.endsWith('+')) {
    verbose = true;
    cmd = cmd.slice(0, -1);
  }

  const owner = (ctx.params.schema || ctx.params.user).toUpperCase();

  switch (cmd) {
    case 'l':
    case 'list':
      return { type: 'query', sql: listDatabases() };
    case 'dn':
      return { type: 'query', sql: listSchemas() };
    case 'du':
      return { type: 'query', sql: listUsers() };
    case 'dt':
      return { type: 'query', sql: listTables(parsePattern(arg, owner)) };
    case 'dv':
      return { type: 'query', sql: listViews(parsePattern(arg, owner)) };
    case 'di':
      return { type: 'query', sql: listIndexes(parsePattern(arg, owner)) };
    case 'df':
      return { type: 'query', sql: listFunctions(parsePattern(arg, owner)) };
    case 'd': {
      if (!arg) {
        // \d 无参：列出表
        return { type: 'query', sql: listTables(parsePattern(undefined, owner)) };
      }
      const p = parsePattern(arg, owner);
      return { type: 'query', sql: describeTable(p.owner, p.like, verbose) };
    }
    case 'conninfo':
      return { type: 'text', text: conninfo(ctx.params) };
    case '?':
    case 'h':
      return { type: 'text', text: helpText() };
    case 'q':
    case 'quit':
      return { type: 'quit' };
    // 开关类：REPL（M3）才有持久状态（\set/\unset 在 runner/shell 提前拦截，不经过此处）
    case 'x':
    case 'timing':
    case 'pset':
    case 'c':
    case 'connect':
      throw new Error(`\\${cmd} is interactive-only (REPL); in non-interactive mode use the matching CLI flag (e.g. -P, -C)`);
    default:
      throw new Error(`unknown meta-command: \\${cmd} (try \\? for the list)`);
  }
}

function conninfo(p: ConnectionParams): string {
  const db = p.database ? `/${p.database}` : '';
  const schema = p.schema ? `, schema=${p.schema}` : '';
  return `Connected: ${p.user}@${p.host}:${p.port}${db}${schema}`;
}

function helpText(): string {
  return [
    'Meta-commands:',
    '  \\l                list databases',
    '  \\dn               list schemas',
    '  \\du               list users',
    '  \\dt [pat]         list tables',
    '  \\dv [pat]         list views',
    '  \\di [pat]         list indexes',
    '  \\df [pat]         list functions/procedures',
    '  \\d  [pat]         list tables / describe table (\\d <table>)',
    '  \\d+ <table>       describe table (with comments)',
    '  \\conninfo         current connection info',
    '  \\?                this help',
    '  \\q                quit / stop remaining execution',
    'REPL-only:',
    '  \\timing [on|off]  toggle execution timing',
    '  \\x [on|off]       expanded display (one column per line)',
    '  \\pset key [val]   set print option (format|null|fieldsep|border|expanded|tuples_only)',
    '  \\c <alias>        switch named connection',
    '  \\i <file>         run script file',
    '  \\e                edit in external editor then run',
    'Variables:',
    '  \\set [name [val]] set/list psql-style variable (\\set alone lists all)',
    '  \\unset name       remove variable',
    '  :name             substitute variable verbatim (unquoted)',
    "  :'name'           substitute as SQL string literal",
    '  :"name"           substitute as SQL identifier',
    '  auto vars         USER HOST PORT DBNAME SCHEMA',
    '  pat supports schema.name and wildcards * ? (filters by current schema; identifiers matched uppercase)',
  ].join('\n');
}

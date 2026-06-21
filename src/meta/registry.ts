/**
 * 元命令注册与分派 (psql 反斜杠命令)
 *
 * M2: 非交互模式 (-c/-f) 下支持字典查询类与 \conninfo / \? / \q.
 * 开关类 (\timing \x \pset \c) 为 REPL (M3) 持久状态; \set / \unset 见 core/vars.ts (两路通用) .
 */

import type { ConnectionParams } from '../core/types';
import { renderServices, type ServiceCatalog } from '../config/service-display';
import {
  parsePattern,
  listDatabases,
  listSchemas,
  listUsers,
  listTables,
  listViews,
  listIndexes,
  listFunctions,
  listSequences,
  listTablespaces,
  listPrivileges,
  listParameters,
  listMviews,
  listSessions,
  listLocks,
  showView,
  showFunction,
} from './catalog';

export interface MetaContext {
  params: ConnectionParams;
  config?: ServiceCatalog;
}

/** 元命令结果: 跑查询并渲染 / 表结构 (按 pattern 解析匹配关系) / 源码原样输出 / 文本 / 停止 */
export type MetaResult =
  | { type: 'query'; sql: string }
  | { type: 'describe'; owner: string; name: string; verbose: boolean }
  | { type: 'source'; sql: string; verbose?: boolean }
  | { type: 'text'; text: string }
  | { type: 'quit' };

/** 行首是否为元命令 */
export function isMetaCommand(line: string): boolean {
  return line.trimStart().startsWith('\\');
}

/** 解析并分派一条元命令 (含前导 \) . 未知命令抛错.  */
export function runMeta(input: string, ctx: MetaContext): MetaResult {
  const body = input.trim().replace(/^\\/, '');
  const parts = body.split(/\s+/);
  let cmd = parts[0] ?? '';
  const arg = parts.slice(1).join(' ').trim() || undefined;

  // 处理尾部修饰: + 详细 (如 \d+ \dt+) , S 系统对象 (如 \dtS) , 可组合任意顺序
  let verbose = false;
  let systemObjects = false;
  while (cmd.length > 1 && (cmd.endsWith('+') || cmd.endsWith('S'))) {
    if (cmd.endsWith('+')) verbose = true;
    else systemObjects = true;
    cmd = cmd.slice(0, -1);
  }

  const owner = (ctx.params.schema || ctx.params.user).toUpperCase();
  // S 修饰: 跨所有 schema (含系统 SYS 等) ; 否则默认当前 schema
  const defOwner = systemObjects ? '%' : owner;

  switch (cmd) {
    case 'l':
    case 'list':
      return { type: 'query', sql: listDatabases() };
    case 'dn':
      return { type: 'query', sql: listSchemas() };
    case 'du':
      return { type: 'query', sql: listUsers() };
    case 'dt':
      return { type: 'query', sql: listTables(parsePattern(arg, defOwner), verbose) };
    case 'dv':
      return { type: 'query', sql: listViews(parsePattern(arg, defOwner)) };
    case 'dm':
      return { type: 'query', sql: listMviews(parsePattern(arg, defOwner), verbose) };
    case 'di':
      return { type: 'query', sql: listIndexes(parsePattern(arg, defOwner)) };
    case 'df':
      return { type: 'query', sql: listFunctions(parsePattern(arg, defOwner)) };
    case 'ds':
      return { type: 'query', sql: listSequences(parsePattern(arg, defOwner)) };
    case 'db':
      return { type: 'query', sql: listTablespaces(parsePattern(arg, defOwner), verbose) };
    case 'dp':
    case 'z':
      return { type: 'query', sql: listPrivileges(parsePattern(arg, defOwner)) };
    case 'dconfig':
      return { type: 'query', sql: listParameters(parsePattern(arg, defOwner)) };
    case 'sessions':
      return { type: 'query', sql: listSessions(verbose) };
    case 'locks':
      return { type: 'query', sql: listLocks(verbose) };
    case 'sv': {
      if (!arg) throw new Error('\\sv requires a view name');
      const dot = arg.indexOf('.');
      return {
        type: 'source',
        sql: showView(dot >= 0 ? arg.slice(0, dot) : owner, dot >= 0 ? arg.slice(dot + 1) : arg),
        verbose, // \sv+ 带行号
      };
    }
    case 'sf': {
      if (!arg) throw new Error('\\sf requires a function/procedure name');
      const dot = arg.indexOf('.');
      return {
        type: 'source',
        sql: showFunction(dot >= 0 ? arg.slice(0, dot) : owner, dot >= 0 ? arg.slice(dot + 1) : arg),
        verbose, // \sf+ 带行号
      };
    }
    case 'd': {
      if (!arg) {
        // \d 无参: 列出表
        return { type: 'query', sql: listTables(parsePattern(undefined, owner)) };
      }
      // pattern 可含通配: 渲染层先解析出所有匹配关系, 再逐个输出多区块详情 (对齐 psql)
      const p = parsePattern(arg, owner);
      return { type: 'describe', owner: p.owner, name: p.like, verbose };
    }
    case 'conninfo':
      return { type: 'text', text: conninfo(ctx.params) };
    case 'dservice':
      if (!ctx.config) throw new Error('\\dservice requires config context');
      return { type: 'text', text: renderServices(ctx.config, arg) };
    case '?':
    case 'h':
      return { type: 'text', text: helpText() };
    case 'q':
    case 'quit':
      return { type: 'quit' };
    // 开关/缓冲类: REPL (M3) 才有持久状态 (\set/\unset 在 runner/shell 提前拦截, 不经过此处)
    case 'x':
    case 'timing':
    case 'pset':
    case 'c':
    case 'connect':
    case 'cservice':
    case 'password':
    case 'i':
    case 'ir':
    case 'e':
    case 'ef':
    case 'ev':
    case 'g':
    case 'gx':
    case 'gset':
    case 'gdesc':
    case 'gexec':
    case 'p':
    case 'r':
    case 'reset':
    case 'w':
    case 's':
    case 'o':
    case 'a':
    case 't':
    case 'f':
    case 'watch':
      throw new Error(interactiveOnlyMessage(cmd));
    default:
      throw new Error(`unknown meta-command: \\${cmd} (try \\? for the list)`);
  }
}

function interactiveOnlyMessage(cmd: string): string {
  const hints: Record<string, string> = {
    cservice: 'use --service <name>',
    i: 'use -f <file>',
    o: 'use -o <file>',
    pset: 'use -P key=value',
    timing: 'use --echo-queries or app-side timing if needed',
    x: 'use -P expanded=on|off|auto',
    a: 'use -A / -P format=unaligned',
    t: 'use -t / -P tuples_only=on',
    f: 'use -F <sep> / -P fieldsep=<sep>',
  };
  const hint = hints[cmd];
  return `\\${cmd} is interactive-only (REPL)${hint ? `; in non-interactive mode ${hint}` : ''}`;
}

function conninfo(p: ConnectionParams): string {
  const schema = p.schema ? `, schema=${p.schema}` : '';
  return `Connected: ${p.user}@${p.host}:${p.port}${schema}`;
}

function helpText(): string {
  return [
    'Meta-commands:',
    '  \\l                list databases',
    '  \\dn               list schemas',
    '  \\du               list users',
    '  \\dt[+S] [pat]     list tables (+ comments, S all schemas)',
    '  \\dv [pat]         list views',
    '  \\dm[+] [pat]      list materialized views (dmsql: ALL_MVIEWS)',
    '  \\di [pat]         list indexes',
    '  \\df [pat]         list functions/procedures',
    '  \\ds [pat]         list sequences',
    '  \\d  [pat]         list tables / describe table (\\d <table>)',
    '  \\d+ <table>       describe table (with comments)',
    '  \\db[+] [pat]      list tablespaces (+ files/size) (dmsql: DBA_TABLESPACES)',
    '  \\dp / \\z [pat]    list object access privileges (dmsql: DBA_TAB_PRIVS)',
    '  \\dconfig [pat]    list server parameters (dmsql: V$PARAMETER)',
    '  \\sessions[+]      list sessions (dmsql: V$SESSIONS; + : trx/login/last-activity)',
    '  \\locks[+]         list contended locks (dmsql: V$LOCK/V$TRX; + : all locks + ids)',
    '  \\sv[+] <view>     show view definition (+ : with line numbers)',
    '  \\sf[+] <func>     show function/procedure source (+ : with line numbers)',
    '  \\conninfo         current connection info',
    '  \\encoding [enc]   show/switch output byte encoding (default utf8; e.g. gb18030; env DMSQL_ENCODING)',
    '  \\dservice [name]  list configured services or one service (dmsql-specific)',
    '  \\! [cmd]          run shell command (no arg: subshell)',
    '  \\cd [dir]         change working directory',
    '  \\echo [-n] [text]  write text to stdout (-n: no trailing newline)',
    '  \\qecho [-n] [text] write text to query output (honors \\o)',
    '  \\warn [-n] [text]  write text to stderr',
    '  \\?                this help',
    '  \\q                quit / stop remaining execution',
    'Scripts & REPL:',
    '  \\gset [prefix]    execute query buffer into variables (single row)',
    '  \\gdesc            describe query-buffer result columns',
    '  \\i <file>         run script file',
    '  \\ir <file>        run script file relative to current script',
    'REPL-only:',
    '  \\g [file|\\|cmd]   execute query buffer (to file, or pipe to a shell command)',
    '  \\gx               execute query buffer with expanded output',
    '  \\gexec            run each cell of the query result as SQL',
    '  \\p / \\r           show / reset the query buffer',
    '  \\w <file>         write the query buffer to a file',
    '  \\s [file]         show command history (or write it to a file)',
    '  \\o [file|\\|cmd]   redirect query results to file or |shell command (no arg: stdout)',
    '  \\watch [sec]      re-run last query every sec (Ctrl-C to stop)',
    '  \\timing [on|off]  toggle execution timing',
    '  \\x [on|off|auto]  expanded display (auto = only when row too wide)',
    '  \\a / \\t           toggle unaligned format / tuples-only (psql aliases)',
    '  \\f [char]         show/set field separator for unaligned output',
    '  \\pset key [val]   set a print option (keys below):',
    '      format        aligned|force-aligned|wrapped|unaligned|csv|tsv|json',
    '      columns       <int>  target width for wrapped/auto-wrap (0 = terminal; many-column tables may expand)',
    '      null          <str>  text shown for NULL',
    '      fieldsep      <str>  field separator for unaligned',
    '      tuples_only   on|off    rows only, no header/footer',
    '      border        0|1|2     none / inner rules / full box',
    '      linestyle     ascii|unicode',
    '      expanded      on|off|auto',
    '      pager         on|off    pipe through $PAGER',
    '  \\c [tgt [user [host [port]]]]  switch schema (SET SCHEMA) or reconnect (user/host); - keeps current',
    '  \\cservice <name>  reconnect using a configured service (dmsql-specific)',
    '  \\password [user]  change a user password (hidden input, ALTER USER)',
    '  \\e                edit in external editor then run',
    '  \\ef [func]        edit a function/procedure in $EDITOR then run (no arg: skeleton)',
    '  \\ev [view]        edit a view in $EDITOR then run (no arg: skeleton)',
    'Conditionals (scripts & REPL):',
    '  \\if EXPR / \\elif EXPR / \\else / \\endif   conditional blocks',
    '      EXPR true = on|true|1|yes (else false); :name vars interpolated first',
    'Variables:',
    '  \\set [name [val]] set/list psql-style variable (\\set alone lists all)',
    '  \\unset name       remove variable',
    '  \\prompt [text] name  read one line into variable (text -> stderr)',
    '  \\getenv name envvar  copy environment variable into variable',
    '  \\setenv envvar [val] set/unset a process environment variable',
    '  :name             substitute variable verbatim (unquoted)',
    "  :'name'           substitute as SQL string literal",
    '  :"name"           substitute as SQL identifier',
    '  auto vars         USER HOST PORT SCHEMA (DBNAME = SCHEMA alias)',
    '  ctrl vars         ON_ERROR_STOP, ECHO=queries|all, ECHO_HIDDEN (set via \\set or -v)',
    '  pat supports schema.name and wildcards * ? (filters by current schema; identifiers matched uppercase)',
    '  modifiers: + = more detail, S = all schemas incl. system (combine: \\dt+ \\dtS)',
  ].join('\n');
}

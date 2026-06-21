/**
 * REPL Tab 补全
 */

export const SQL_KEYWORDS = [
  'SELECT', 'FROM', 'WHERE', 'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET',
  'DELETE', 'CREATE', 'TABLE', 'ALTER', 'DROP', 'INDEX', 'VIEW', 'AND', 'OR',
  'NOT', 'IN', 'IS', 'NULL', 'LIKE', 'BETWEEN', 'ORDER', 'BY', 'GROUP',
  'HAVING', 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'OUTER', 'ON', 'UNION', 'ALL',
  'DISTINCT', 'AS', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'LIMIT', 'OFFSET',
  'COMMIT', 'ROLLBACK', 'DUAL', 'SYSDATE',
];

export const META_COMMANDS = [
  '\\l', '\\dn', '\\du', '\\dt', '\\dv', '\\dm', '\\di', '\\df', '\\ds', '\\d', '\\d+',
  '\\db', '\\dp', '\\z', '\\dconfig', '\\sessions', '\\locks',
  '\\sf', '\\sv',
  '\\conninfo', '\\encoding', '\\timing', '\\x', '\\pset', '\\set', '\\unset', '\\prompt', '\\getenv', '\\setenv', '\\c', '\\cservice', '\\dservice', '\\i', '\\ir', '\\e', '\\ef', '\\ev', '\\password',
  '\\g', '\\gx', '\\gexec', '\\gset', '\\gdesc', '\\p', '\\r', '\\w', '\\s', '\\o', '\\watch',
  '\\a', '\\t', '\\f',
  '\\if', '\\elif', '\\else', '\\endif',
  '\\!', '\\cd', '\\echo', '\\qecho', '\\warn',
  '\\?', '\\q',
];

export interface CompletionSources {
  keywords: string[];
  metaCommands: string[];
  tables: string[];
  views: string[];
  functions: string[];
  schemas: string[];
  aliases: string[];
}

/** \pset 的 key 与各 key 的取值候选 (用于 Tab 补全; 同时供 shell 补全 -P 复用) */
export const PSET_KEYS = [
  'format', 'columns', 'null', 'fieldsep', 'tuples_only', 'border', 'linestyle', 'expanded', 'pager',
];
const PSET_VALUES: Record<string, string[]> = {
  format: ['aligned', 'force-aligned', 'wrapped', 'unaligned', 'csv', 'tsv', 'json'],
  linestyle: ['ascii', 'unicode'],
  border: ['0', '1', '2'],
  expanded: ['on', 'off', 'auto'],
  tuples_only: ['on', 'off'],
  pager: ['on', 'off'],
};

/** 表名兜底的对象类元命令 (\d* 系列; 视图/函数/通用 \d 已在前面分流) */
function isObjectMeta(cmd: string): boolean {
  return cmd.startsWith('\\d');
}

/** 接受 视图名 作参数的元命令 (\dv / \sv / \ev) */
function isViewMeta(cmd: string): boolean {
  return cmd === '\\dv' || cmd === '\\sv' || cmd === '\\ev';
}

/** 接受 函数/过程名 作参数的元命令 (\df / \sf / \ef) */
function isFunctionMeta(cmd: string): boolean {
  return cmd === '\\df' || cmd === '\\sf' || cmd === '\\ef';
}

/** 纯函数: 给定输入行, 返回补全候选与被补全的 token */
export function getCompletions(
  line: string,
  src: CompletionSources
): { matches: string[]; token: string } {
  const trimmed = line.trimStart();

  // 元命令上下文
  if (trimmed.startsWith('\\')) {
    const parts = trimmed.split(/\s+/);
    const cmd = parts[0];
    const token = parts[parts.length - 1];
    // "\cservice <service>" / "\dservice <service>": 补全 service 别名.
    if (parts.length > 1 && (cmd === '\\cservice' || cmd === '\\dservice')) {
      return { matches: filterPrefix(src.aliases, token), token };
    }
    // "\c <tgt>": 补全切换目标 (第一个参数, 即目标 schema 名; 后续 user/host/port 无候选不补)
    if ((cmd === '\\c' || cmd === '\\connect') && parts.length === 2) {
      const up = token.toUpperCase();
      return { matches: src.schemas.filter((s) => s.toUpperCase().startsWith(up)), token };
    }
    // "\pset <key> [val]": 补全 key, 再补全该 key 的取值
    if (cmd === '\\pset' && parts.length === 2) {
      return { matches: filterPrefix(PSET_KEYS, token), token };
    }
    if (cmd === '\\pset' && parts.length === 3) {
      const vals = PSET_VALUES[parts[1].toLowerCase()] ?? [];
      return { matches: filterPrefix(vals, token), token };
    }
    // "\x [on|off|auto]"
    if (cmd === '\\x' && parts.length === 2) {
      return { matches: filterPrefix(['on', 'off', 'auto'], token), token };
    }
    // 对象名补全 (按当前 schema 缓存; 含 schema. 前缀时不补). 分流顺序很重要:
    // \df/\sf/\ef 和 \dv/\sv/\ev 都以 \d/\s 开头, 需先于 \d* 表名兜底判断.
    // 先去掉尾部 +/S 修饰再分类 (与 registry 一致), 使 \sv+ / \dv+ / \dtS 等变体也正确分流.
    if (parts.length > 1 && !token.includes('.')) {
      const up = token.toUpperCase();
      const starts = (xs: string[]): string[] => xs.filter((x) => x.toUpperCase().startsWith(up));
      const base = cmd.replace(/[+S]+$/, '');
      // 函数类 (\df / \sf / \ef): 补函数/过程名
      if (isFunctionMeta(base)) return { matches: starts(src.functions), token };
      // 视图类 (\dv / \sv / \ev): 补视图名
      if (isViewMeta(base)) return { matches: starts(src.views), token };
      // 通用 \d <name>: 表或视图皆可 (对齐 psql)
      if (base === '\\d') return { matches: [...starts(src.tables), ...starts(src.views)], token };
      // 其余 \d* (\dt 等): 表名兜底
      if (isObjectMeta(base)) return { matches: starts(src.tables), token };
    }
    // 已在参数位但无可补来源 → 不补 (避免把命令名当参数候选)
    if (parts.length > 1) return { matches: [], token };
    // 补全元命令本身
    return { matches: filterPrefix(src.metaCommands, cmd), token: cmd };
  }

  // SQL 上下文: 补全最后一个词 (关键字 + 表名)
  const m = line.match(/[\w$.]*$/);
  const token = m ? m[0] : '';
  if (!token) return { matches: [], token: '' };

  const upper = token.toUpperCase();
  const kw = src.keywords.filter((k) => k.startsWith(upper));
  const tbl = src.tables.filter((t) => t.toUpperCase().startsWith(upper));
  return { matches: [...kw, ...tbl], token };
}

function filterPrefix(list: string[], token: string): string[] {
  return list.filter((x) => x.startsWith(token));
}

/** 适配 readline completer 签名 */
export function makeReadlineCompleter(getSrc: () => CompletionSources) {
  return (line: string): [string[], string] => {
    const { matches, token } = getCompletions(line, getSrc());
    return [matches.length ? matches : [], token];
  };
}

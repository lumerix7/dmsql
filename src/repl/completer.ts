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
  '\\l', '\\dn', '\\du', '\\dt', '\\dv', '\\di', '\\df', '\\ds', '\\d', '\\d+',
  '\\sf', '\\sv',
  '\\conninfo', '\\timing', '\\x', '\\pset', '\\set', '\\unset', '\\c', '\\i', '\\e',
  '\\g', '\\gx', '\\gexec', '\\p', '\\r', '\\o', '\\watch',
  '\\if', '\\elif', '\\else', '\\endif',
  '\\!', '\\cd', '\\echo', '\\qecho',
  '\\?', '\\q',
];

export interface CompletionSources {
  keywords: string[];
  metaCommands: string[];
  tables: string[];
  aliases: string[];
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
    // "\c <alias>": 补全连接别名
    if (parts.length > 1 && (parts[0] === '\\c' || parts[0] === '\\connect')) {
      const token = parts[parts.length - 1];
      return { matches: filterPrefix(src.aliases, token), token };
    }
    // 补全元命令本身
    return { matches: filterPrefix(src.metaCommands, parts[0]), token: parts[0] };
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

/**
 * SQL 拆分 - 按 ; 拆分多条语句, 并识别 PL/SQL 块与独占行 `/` 终止符
 *
 * 正确跳过: 单/双引号字符串, -- 行注释,  / * * / 块注释.
 * PL/SQL 块 (匿名 BEGIN/DECLARE, 或 CREATE [OR REPLACE] PROCEDURE/FUNCTION/PACKAGE/
 * TRIGGER/TYPE) 内部的 `;` 不作终止; 这类块以独占一行的 `/` 终止 (对齐 DM disql / sqlplus).
 * 独占一行的 `/` 同样可终止普通语句缓冲 (sqlplus 习惯).
 */

export function splitStatements(input: string): string[] {
  const { statements, remainder } = splitWithRemainder(input);
  const tail = remainder.trim();
  return tail ? [...statements, tail] : statements;
}

/**
 * 拆分出已完成的语句 (以 ; 或独占行 / 结尾) , 并返回尾部未完成片段 (用于 REPL 多行累积) .
 */
export function splitWithRemainder(input: string): {
  statements: string[];
  remainder: string;
} {
  const statements: string[] = [];
  let current = '';
  // 当前语句是否 PL/SQL 块: null 表示尚未判定 (遇首个 ; 时惰性判定并缓存) .
  let plsql: boolean | null = null;

  let inSingle = false; // '...'
  let inDouble = false; // "..."
  let inLineComment = false; // -- ...
  let inBlockComment = false; // /* ... */

  const pushCurrent = (): void => {
    const trimmed = current.trim();
    if (trimmed) statements.push(trimmed);
    current = '';
    plsql = null;
  };

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    const next = input[i + 1];

    // 注释/字符串内部的处理优先
    if (inLineComment) {
      current += ch;
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      current += ch;
      if (ch === '*' && next === '/') {
        current += next;
        i++;
        inBlockComment = false;
      }
      continue;
    }
    if (inSingle) {
      current += ch;
      // SQL 中 '' 为转义的单引号
      if (ch === "'" && next === "'") {
        current += next;
        i++;
      } else if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      current += ch;
      if (ch === '"') inDouble = false;
      continue;
    }

    // 普通上下文: 检测进入注释/字符串
    if (ch === '-' && next === '-') {
      inLineComment = true;
      current += ch;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      current += ch + next;
      i++;
      continue;
    }
    // 独占一行的 `/`: 终止当前缓冲 (PL/SQL 块的标准终止符, 也兼容普通语句)
    if (ch === '/' && tailIsBlankLine(current) && restOfLineBlank(input, i + 1)) {
      pushCurrent();
      // 跳过该行剩余空白直到换行 (含) ; 到 EOF 则结束
      let j = i + 1;
      while (j < input.length && input[j] !== '\n') j++;
      i = j;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      current += ch;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      current += ch;
      continue;
    }

    if (ch === ';') {
      if (plsql === null) plsql = isPlsqlBlock(current);
      // PL/SQL 块内的 ; 是语句一部分, 不终止 (等独占行 /)
      if (plsql) {
        current += ch;
        continue;
      }
      pushCurrent();
      continue;
    }

    current += ch;
  }

  return { statements, remainder: current };
}

/** current 自最后一个换行以来是否全为空白 (判断 `/` 是否独占行的左半) */
function tailIsBlankLine(s: string): boolean {
  const nl = s.lastIndexOf('\n');
  const tail = nl === -1 ? s : s.slice(nl + 1);
  return /^\s*$/.test(tail);
}

/** input[from..行尾] 是否全为空白 (判断 `/` 是否独占行的右半; 到 EOF 视为是) */
function restOfLineBlank(input: string, from: number): boolean {
  for (let k = from; k < input.length; k++) {
    if (input[k] === '\n') return true;
    if (!/\s/.test(input[k])) return false;
  }
  return true;
}

/** 去掉开头的空白与注释 (-- 行注释 / 块注释) , 用于判定首关键字 */
function stripLeadingNoise(s: string): string {
  let t = s;
  for (;;) {
    const before = t;
    t = t.replace(/^\s+/, '');
    if (t.startsWith('--')) {
      const nl = t.indexOf('\n');
      t = nl === -1 ? '' : t.slice(nl + 1);
    } else if (t.startsWith('/*')) {
      const e = t.indexOf('*/');
      t = e === -1 ? '' : t.slice(e + 2);
    }
    if (t === before) break;
  }
  return t;
}

/** 语句是否为 PL/SQL 块 (其内部 ; 不终止, 需独占行 / 终止) */
function isPlsqlBlock(s: string): boolean {
  const head = stripLeadingNoise(s);
  return (
    /^(DECLARE|BEGIN)\b/i.test(head) ||
    /^CREATE\s+(OR\s+REPLACE\s+)?(PROCEDURE|FUNCTION|PACKAGE|TRIGGER|TYPE)\b/i.test(head)
  );
}

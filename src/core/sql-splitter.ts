/**
 * SQL 拆分 - 按 ; 拆分多条语句
 *
 * 正确跳过：单/双引号字符串、-- 行注释、 / * * / 块注释。
 * M1 不处理 PL-SQL 块（BEGIN...END;）的内部分号，留待 M2。
 */

export function splitStatements(input: string): string[] {
  const { statements, remainder } = splitWithRemainder(input);
  const tail = remainder.trim();
  return tail ? [...statements, tail] : statements;
}

/**
 * 拆分出已完成（以 ; 结尾）的语句，并返回尾部未完成片段（用于 REPL 多行累积）。
 */
export function splitWithRemainder(input: string): {
  statements: string[];
  remainder: string;
} {
  const statements: string[] = [];
  let current = '';

  let inSingle = false; // '...'
  let inDouble = false; // "..."
  let inLineComment = false; // -- ...
  let inBlockComment = false; // /* ... */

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

    // 普通上下文：检测进入注释/字符串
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
      const trimmed = current.trim();
      if (trimmed) statements.push(trimmed);
      current = '';
      continue;
    }

    current += ch;
  }

  return { statements, remainder: current };
}

/**
 * 错误映射 - 将 dmdb DBError 转为更友好的信息
 *
 * 重点：-2106 无效的表或视图名 + 裸 v/gv/x 名 → 提示 v$ 被 shell 吃掉 $（见 docs/design/04）
 */

interface DBErrorLike {
  errCode?: number;
  message?: string;
}

/** 包装后的错误，携带可选提示 */
export class CliError extends Error {
  constructor(
    message: string,
    public readonly errCode?: number,
    public readonly hint?: string,
    public readonly cause?: unknown
  ) {
    super(message);
    this.name = 'CliError';
  }
}

/**
 * 把任意错误（含 dmdb DBError）映射为 CliError。
 * @param sql 触发错误的 SQL 原文，用于检测 v$ 坑
 */
export function mapError(error: unknown, sql: string): CliError {
  const e = error as DBErrorLike;
  const message = e?.message ?? String(error);
  const errCode = typeof e?.errCode === 'number' ? e.errCode : undefined;

  let hint: string | undefined;

  // -2106：无效的表或视图名。若 SQL 中疑似 V$/GV$/X$ 被 shell 展开吃掉 $，给出提示。
  if (errCode === -2106 && looksLikeEatenDollar(sql)) {
    hint =
      "A V$ dynamic view may have lost its `$` to shell expansion (in double quotes $name is treated as a variable).\n" +
      "  Use single quotes:  dmsql -c 'select * from v$version'\n" +
      "  Or escape $:        dmsql -c \"select * from v\\$version\"";
  }

  return new CliError(message, errCode, hint, error);
}

/**
 * 检测 SQL 是否疑似 "v$xxx 被吃成 v"。
 * 命中条件：from/join 后跟一个裸的 v / gv / x（后面不是字母数字下划线/$），
 * 这通常是 v$xxx 在 shell 双引号下丢了 $后面的部分。
 */
function looksLikeEatenDollar(sql: string): boolean {
  return /\b(from|join)\s+(g?v|x)\b(?!\s*[\w$])/i.test(sql);
}

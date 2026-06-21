/**
 * psql 风格变量系统 (\set / \unset + :var 插值)
 *
 * - VarStore: 可变变量存储, 跨语句累积; runner (非交互) 与 repl (REPL) 各持一份
 * - interpolate: lexer-aware 文本插值, 支持 :name / :'name' / :"name"
 * - applySetCommand: 解析并执行 \set / \unset, 就地改 vars
 *
 * 插值的上下文跳过 (单/双引号, -- 行注释, C 风格块注释) 必须与
 * core/sql-splitter.ts 的 splitWithRemainder 保持一致 -- 改一处须同步另一处.
 * DM 不使用 dollar-quoting, 故与 splitter 保持同等范围 (不处理 $$...$$ / q'[...]') .
 *
 * ⚠️ DM (Oracle 系) 也用 :name / :1 作为绑定参数占位符, 与 psql :name 变量语法冲突.
 * 本工具当前未启用绑定参数 (runStatement 恒以空 binds 调用) , 且未定义的 :name 会原样
 * 透传给 DM; 仅当存在同名 psql 变量时变量才生效. 使用时请让变量名与绑定名错开.
 * 无歧义形式: :'name' (字符串字面量) , :"name" (标识符) .
 */

import type { ConnectionParams } from './types';

/** 合法变量名: 字母/下划线开头, 后跟字母/数字/下划线 (对齐 psql)  */
const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * 自动变量名 (由连接参数重种) .
 * DBNAME 是 SCHEMA 的兼容别名 (DM 无独立 database) : 值恒等于 SCHEMA,
 * 仅为让 psql 脚本里的 :DBNAME 仍有自动值 (与 -d/--database, DMDATABASE 兼容策略一致) .
 */
const AUTO_VARS = ['USER', 'HOST', 'PORT', 'DBNAME', 'SCHEMA'] as const;

/** 可变变量存储; runner 单次 run / repl 单次会话各持有一个 */
export class VarStore {
  private readonly vars = new Map<string, string>();

  constructor(params?: ConnectionParams) {
    if (params) this.reseedAuto(params);
  }

  get(name: string): string | undefined {
    return this.vars.get(name);
  }

  has(name: string): boolean {
    return this.vars.has(name);
  }

  set(name: string, value: string): void {
    this.vars.set(name, value);
  }

  delete(name: string): boolean {
    return this.vars.delete(name);
  }

  /** 已按名排序的所有变量 (供 \set 无参列举)  */
  entries(): Array<[string, string]> {
    return [...this.vars.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  }

  /** 用连接参数重种自动变量; 初始化与 \c 切换后调用 (覆盖同名用户变量)  */
  reseedAuto(p: ConnectionParams): void {
    this.vars.set('USER', p.user);
    this.vars.set('HOST', p.host);
    this.vars.set('PORT', String(p.port));
    this.vars.set('SCHEMA', p.schema ?? '');
    this.vars.set('DBNAME', p.schema ?? ''); // 兼容别名: 恒等于 SCHEMA
  }
}

/**
 * lexer-aware 插值. 逐字符扫描, 跳过单/双引号串与注释 (与 splitter 同步) ,
 * 仅在"普通"上下文识别 :name / :'name' / :"name".
 * - 未定义变量: 三种形式均原样保留 (psql 行为, 不静默误替换) .
 * - :name 原样文本插入; :'name' 包成 SQL 字符串字面量 (内嵌 ' 双写) ;
 *   :"name" 包成 SQL 标识符 (内嵌 " 双写) .
 */
/**
 * 把 `:name` / `:'name'` / `:"name"` 替换为变量值.
 * plain=true: 纯文本模式 (如 \echo/\qecho/\warn 参数) , 不识别 SQL 注释/引号上下文,
 *             故 `--` `/* *\/` `'` `"` 不再抑制其后的变量替换 (对齐 psql echo 语义) .
 */
export function interpolate(sql: string, vars: VarStore, plain = false): string {
  // 快路径: 语句无冒号则不可能含变量引用, 原样返回 (绝大多数语句走此分支)
  if (!sql.includes(':')) return sql;

  let out = '';
  let i = 0;
  const n = sql.length;

  // 与 sql-splitter.ts 的 splitWithRemainder 相同的 4 状态
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;

  while (i < n) {
    const ch = sql[i];
    const next = sql[i + 1];

    // 注释/字符串内部: 原样输出, 维护状态
    if (inLineComment) {
      out += ch;
      if (ch === '\n') inLineComment = false;
      i++;
      continue;
    }
    if (inBlockComment) {
      out += ch;
      if (ch === '*' && next === '/') {
        out += next;
        i += 2;
        inBlockComment = false;
        continue;
      }
      i++;
      continue;
    }
    if (inSingle) {
      out += ch;
      if (ch === "'" && next === "'") {
        out += next;
        i += 2;
        continue;
      }
      if (ch === "'") inSingle = false;
      i++;
      continue;
    }
    if (inDouble) {
      out += ch;
      if (ch === '"') inDouble = false;
      i++;
      continue;
    }

    // 普通上下文: 检测进入注释/字符串 (plain 文本不识别 SQL 注释/引号, 全程可替换)
    if (!plain) {
      if (ch === '-' && next === '-') {
        inLineComment = true;
        out += ch;
        i++;
        continue;
      }
      if (ch === '/' && next === '*') {
        inBlockComment = true;
        out += ch + next;
        i += 2;
        continue;
      }
      if (ch === "'") {
        inSingle = true;
        out += ch;
        i++;
        continue;
      }
      if (ch === '"') {
        inDouble = true;
        out += ch;
        i++;
        continue;
      }
    }

    // 变量替换: 仅普通上下文的 ':'
    if (ch === ':') {
      const replaced = tryVariable(sql, i, vars);
      if (replaced) {
        out += replaced.text;
        i = replaced.next;
        continue;
      }
      // 不是变量 (冒号后跟数字/符号/行尾) : 原样输出 ':'
      out += ch;
      i++;
      continue;
    }

    out += ch;
    i++;
  }

  return out;
}

/**
 * 在 sql[pos] == ':' 处尝试识别变量引用.
 * 返回 { text: 替换文本, next: 消费到的下标 } 或 undefined (非变量) .
 * 未定义变量时 text 为原样 token (含 : / ' / " 与名字) , next 越过整个 token.
 */
function tryVariable(
  sql: string,
  pos: number,
  vars: VarStore
): { text: string; next: number } | undefined {
  const after = pos + 1;
  const ch = sql[after];

  // :'name' -- SQL 字符串字面量
  if (ch === "'") {
    const end = sql.indexOf("'", after + 1);
    if (end === -1) return undefined; // 未终止: 原样保留 ':'
    const name = sql.slice(after + 1, end);
    const token = sql.slice(pos, end + 1); // 含 :'name'
    if (!NAME_RE.test(name)) return { text: token, next: end + 1 }; // 非法名: 原样
    const value = vars.get(name);
    return {
      text: value === undefined ? token : `'${value.replace(/'/g, "''")}'`,
      next: end + 1,
    };
  }

  // :"name" -- SQL 标识符
  if (ch === '"') {
    const end = sql.indexOf('"', after + 1);
    if (end === -1) return undefined;
    const name = sql.slice(after + 1, end);
    const token = sql.slice(pos, end + 1);
    if (!NAME_RE.test(name)) return { text: token, next: end + 1 };
    const value = vars.get(name);
    return {
      text: value === undefined ? token : `"${value.replace(/"/g, '""')}"`,
      next: end + 1,
    };
  }

  // :name -- 原样文本
  if (ch && /[A-Za-z_]/.test(ch)) {
    let j = after + 1;
    while (j < sql.length && /[A-Za-z0-9_]/.test(sql[j])) j++;
    const name = sql.slice(after, j);
    const value = vars.get(name);
    return { text: value === undefined ? sql.slice(pos, j) : value, next: j };
  }

  return undefined; // ':' 后跟数字/空格/符号/行尾 -- 非变量
}

/** 行首是否为 \set / \unset (meta-command 文本, 含前导 \)  */
export function isSetCommand(line: string): boolean {
  return /^\s*\\(un)?set\b/.test(line);
}

/** 把 raw 值两端的一层成对引号剥掉 (不处理内部转义)  */
function stripOneQuoteLayer(v: string): string {
  if (
    v.length >= 2 &&
    ((v[0] === "'" && v[v.length - 1] === "'") ||
      (v[0] === '"' && v[v.length - 1] === '"'))
  ) {
    return v.slice(1, -1);
  }
  return v;
}

/**
 * 解析并执行 \set / \unset (整行含前导 \) , 就地修改 vars.
 * 返回状态消息字符串 (由调用方决定写到 stdout 还是 stderr) .
 *
 * - \set            列举所有变量 (name = 'value')
 * - \set NAME       置空串
 * - \set NAME val   val = 名后余部 (保留内部空格) , 剥一层成对引号
 * - \unset NAME     删除变量
 */
export function applySetCommand(input: string, vars: VarStore): { message: string } {
  const body = input.trim().replace(/^\\/, '');

  // 拆出命令名与命令之后的余部 (余部保留内部空白)
  const sp = body.search(/\s/);
  const cmd = sp === -1 ? body : body.slice(0, sp);
  const after = sp === -1 ? '' : body.slice(sp).trimStart();

  if (cmd === 'set') {
    if (after === '') {
      const all = vars.entries();
      return {
        message: all.length
          ? all.map(([k, v]) => `${k} = '${v}'`).join('\n')
          : '(no variables)',
      };
    }
    const nsp = after.search(/\s/);
    const name = nsp === -1 ? after : after.slice(0, nsp);
    if (!NAME_RE.test(name)) {
      throw new Error(`invalid variable name: ${name}`);
    }
    const rawValue = nsp === -1 ? '' : after.slice(nsp).trim();
    const value = stripOneQuoteLayer(rawValue);
    vars.set(name, value);
    return { message: `${name} = '${value}'` };
  }

  if (cmd === 'unset') {
    const nsp = after.search(/\s/);
    const name = nsp === -1 ? after : after.slice(0, nsp);
    if (!name || !NAME_RE.test(name)) {
      throw new Error('\\unset requires a variable name');
    }
    vars.delete(name);
    return { message: `unset: ${name}` };
  }

  throw new Error(`not a \\set/\\unset command: ${input}`);
}

/** 变量名是否合法 (对齐 psql \set 规则)  */
export function isValidVarName(name: string): boolean {
  return NAME_RE.test(name);
}

/** \getenv / \setenv: 进程环境变量 ↔ dmsql 变量 (两路通用, 不送 DB) */
export function isEnvCommand(line: string): boolean {
  return /^\s*\\(get|set)env\b/.test(line);
}

/**
 * 解析并执行 \getenv / \setenv (整行含前导 \) .
 * - \getenv VARNAME ENVVAR  读环境变量 ENVVAR 写入 dmsql 变量 VARNAME; ENVVAR 未设则不改变量 (对齐 psql)
 * - \setenv ENVVAR [VALUE]  设进程环境变量 (影响后续 \! 子进程) ; 省略 VALUE 则删除
 */
export function applyEnvCommand(input: string, vars: VarStore): { message: string } {
  const body = input.trim().replace(/^\\/, '');
  const sp = body.search(/\s/);
  const cmd = sp === -1 ? body : body.slice(0, sp);
  const after = sp === -1 ? '' : body.slice(sp).trimStart();

  if (cmd === 'getenv') {
    const m = after.match(/^(\S+)\s+(\S+)\s*$/);
    if (!m) throw new Error('\\getenv requires: \\getenv VARNAME ENVVAR');
    const name = m[1]!;
    const envvar = m[2]!;
    if (!NAME_RE.test(name)) throw new Error(`invalid variable name: ${name}`);
    const val = process.env[envvar];
    if (val === undefined) return { message: `\\getenv: $${envvar} is not set` };
    vars.set(name, val);
    return { message: `${name} = '${val}'` };
  }

  if (cmd === 'setenv') {
    const nsp = after.search(/\s/);
    const envvar = nsp === -1 ? after : after.slice(0, nsp);
    if (!envvar) throw new Error('\\setenv requires an environment variable name');
    if (nsp === -1) {
      delete process.env[envvar];
      return { message: `unsetenv: ${envvar}` };
    }
    process.env[envvar] = stripOneQuoteLayer(after.slice(nsp).trim());
    return { message: `setenv: ${envvar}` };
  }

  throw new Error(`not a \\getenv/\\setenv command: ${input}`);
}

/**
 * 解析 -v/--variable/--set 的 NAME=VALUE. 无 `=` 则值为空串 (对齐 psql \set NAME) .
 * 名非法时抛错.
 */
export function parseVarAssignment(s: string): { name: string; value: string } {
  const eq = s.indexOf('=');
  const name = eq === -1 ? s : s.slice(0, eq);
  const value = eq === -1 ? '' : s.slice(eq + 1);
  if (!NAME_RE.test(name)) {
    throw new Error(`invalid variable name: ${name}`);
  }
  return { name, value };
}

/** psql 风格布尔变量真值判定 (on/true/1/yes, 大小写不敏感) ; 用于 ON_ERROR_STOP 等控制变量 */
export function varIsOn(v: string | undefined): boolean {
  return v !== undefined && /^(on|true|1|yes)$/i.test(v);
}

/** ECHO 变量是否要求回显发往服务器的 SQL (queries / all)  */
export function echoesQueries(echo: string | undefined): boolean {
  return echo === 'queries' || echo === 'all';
}

/** HISTSIZE 默认值: REPL 历史保留条数 (对齐 psql readline stifle 默认 500)  */
export const DEFAULT_HIST_SIZE = 500;

/**
 * 解析 HISTSIZE 变量为非负十进制整数. `0` 表示不留历史 (对齐 psql `HISTSIZE=0`) .
 * 拒绝 `0x10` / `1e3` / 负 / 非数字 / 空白 → 回退 DEFAULT_HIST_SIZE.
 * 运行时 \set 改值后, REPL 在每个 line 钩子重新解析, 即时生效.
 */
export function resolveHistSize(v: string | undefined): number {
  const s = v?.trim();
  if (s && /^[0-9]+$/.test(s)) return Number(s); // 含 0 (= 不留历史)
  return DEFAULT_HIST_SIZE;
}

export { AUTO_VARS };

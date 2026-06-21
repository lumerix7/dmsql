/**
 * 非交互执行器 - 聚合 -c / -f / stdin, 建连, 逐条执行并渲染
 *
 * 同时识别行首的反斜杠元命令 (\dt 等) , 分派到 meta 模块.
 */

import fs from 'fs';
import path from 'path';
import chalk from 'chalk';
import { Connection } from './core/connection';
import { runStatement } from './core/query-engine';
import { splitStatements, splitWithRemainder } from './core/sql-splitter';
import { CliError } from './core/error-mapper';
import { renderResult } from './render';
import { createPager } from './render/pager';
import { isMetaCommand, runMeta } from './meta/registry';
import { renderDescribe } from './meta/describe';
import { isCopyCommand, parseCopy, runCopy } from './meta/copy';
import { encodingInfo } from './meta/catalog';
import {
  isEncodingCommand,
  parseEncodingArg,
  setOutputEncoding,
  getOutputEncoding,
  decodeIn,
} from './core/encoding';
import { isClientCommand, runClientCommand } from './meta/client';
import { describeQuery, isQueryToolCommand, parseQueryTool, runGset } from './meta/query-tools';
import { CondStack, isConditional } from './core/cond';
import type { ServiceCatalog } from './config/service-display';
import {
  VarStore,
  interpolate,
  applySetCommand,
  isSetCommand,
  applyEnvCommand,
  isEnvCommand,
  varIsOn,
  echoesQueries,
} from './core/vars';
import { isPromptCommand, parsePrompt, readStdinLine } from './meta/prompt';
import type { ConnectionParams, RenderOptions } from './core/types';

export interface RunOptions {
  params: ConnectionParams;
  /** 待执行的 SQL 文本块 (每块可含多条语句)  */
  sources: SourceInput[];
  render: RenderOptions;
  outFile?: string;
  quiet: boolean;
  verbose: boolean;
  /** 是否允许分页 (-P pager=off 关闭)  */
  pager: boolean;
  /** -1: 把全部语句包在一个事务里 (成功提交/失败回滚)  */
  singleTransaction: boolean;
  /** -v/--variable 等预置变量 (含 ECHO / ECHO_HIDDEN / ON_ERROR_STOP 等控制变量)  */
  initialVars?: Record<string, string>;
  /** 配置 service 目录, 供 \dservice 等不建连元命令使用 */
  config?: ServiceCatalog;
}

export type SourceInput = string | { text: string; file?: string };

/** \i/\ir 嵌套包含的深度上限: 防止自引用/环导致 items 无限增长 (OOM) */
export const MAX_INCLUDE_DEPTH = 64;

type Item =
  | { kind: 'sql' | 'meta'; text: string; sourceFile?: string; depth?: number }
  | { kind: 'meta-sql'; text: string; sql: string; sqlCount: number; sourceFile?: string; depth?: number }
  | { kind: 'copy-stdin'; text: string; data: string; sourceFile?: string; depth?: number };

/** 去掉 --行注释 与 块注释 后是否只剩空白 (仅用于 flush 的空语句判定, 不改原文) */
function isBlankOrCommentOnly(sql: string): boolean {
  return (
    sql
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .replace(/--[^\n]*/g, ' ')
      .trim() === ''
  );
}

/** \copy ... from stdin? (脚本内联数据模式; 解析失败按非内联处理) */
function isCopyFromStdin(meta: string): boolean {
  if (!isCopyCommand(meta)) return false;
  try {
    const spec = parseCopy(meta);
    return spec.direction === 'from' && spec.file.toLowerCase() === 'stdin';
  } catch {
    return false;
  }
}

/** 把来源拆成有序的 SQL / 元命令条目 (元命令以行为单位)  */
export function extractItems(sources: SourceInput[]): Item[] {
  const items: Item[] = [];
  let sqlBuf = '';
  const flush = (sourceFile?: string) => {
    // 跳过纯注释/空白语句: splitStatements 对 "-- 注释" 会返回该注释串, 直接发给 DB 会解析报错.
    // 这在元命令 (如 \copy) 紧跟头部注释时会触发 (dmdump --data-only --copy 无 SET SCHEMA) .
    for (const sql of splitStatements(sqlBuf)) {
      if (!isBlankOrCommentOnly(sql)) items.push({ kind: 'sql', text: sql, sourceFile });
    }
    sqlBuf = '';
  };
  for (const src of sources) {
    const text = typeof src === 'string' ? src : src.text;
    const sourceFile = typeof src === 'string' ? undefined : src.file;
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (isMetaCommand(line)) {
        const meta = line.trim();
        // 内联 \copy ... from stdin: 吞掉后续行作为数据, 直到独占一行的 \. (对齐 psql COPY)
        if (isCopyFromStdin(meta)) {
          flush(sourceFile);
          const dataLines: string[] = [];
          i++;
          for (; i < lines.length && lines[i].trim() !== '\\.'; i++) dataLines.push(lines[i]);
          // 循环停在 \. 行 (或越界); for 的 i++ 会跳过 \.
          items.push({ kind: 'copy-stdin', text: meta, data: dataLines.join('\n'), sourceFile });
        } else if (isQueryToolCommand(meta)) {
          // 对齐 psql: 已用 ; 结束的语句照常执行; 仅尾部未结束的缓冲喂给 \gset/\gdesc.
          const { statements, remainder } = splitWithRemainder(sqlBuf);
          sqlBuf = '';
          for (const sql of statements) items.push({ kind: 'sql', text: sql, sourceFile });
          const target = remainder.trim();
          items.push({
            kind: 'meta-sql',
            text: meta,
            sql: target,
            sqlCount: target ? 1 : 0,
            sourceFile,
          });
        } else {
          flush(sourceFile);
          items.push({ kind: 'meta', text: meta, sourceFile });
        }
      } else {
        sqlBuf += line + '\n';
      }
    }
    // 每个来源 (每个 -c / 每个 -f 文件) 是独立的语句边界, 避免相邻 -c 被拼接
    flush(sourceFile);
  }
  return items;
}

/** 执行全部条目, 返回进程退出码 (0 成功 / 1 失败)  */
export async function run(opts: RunOptions): Promise<number> {
  const fileStream = opts.outFile ? fs.createWriteStream(opts.outFile) : null;
  const pager = fileStream ? null : createPager(opts.pager, false);
  const out: NodeJS.WritableStream =
    fileStream ?? pager?.stream ?? process.stdout;

  // 惰性建连: 纯文本元命令 (\? \conninfo) 无需连接数据库
  const conn = new Connection(opts.params);
  // psql 风格变量 (\set / :var) : 本地状态, 随本次 run 存在, 预种自动变量;
  // 再叠加 -v/--variable 等 CLI 预置变量 (覆盖自动变量, 对齐 psql -v 优先) .
  const vars = new VarStore(opts.params);
  if (opts.initialVars) {
    for (const [k, v] of Object.entries(opts.initialVars)) vars.set(k, v);
  }
  const cond = new CondStack(); // \if/\elif/\else/\endif 条件栈
  let opened = false;
  const ensureOpen = async () => {
    if (!opened) {
      await conn.open();
      opened = true;
    }
  };

  const autoCommit = !opts.singleTransaction;
  let exitCode = 0;
  try {
    const items = extractItems(opts.sources);
    for (let i = 0; i < items.length; i++) {
      const item = items[i]!;
      try {
        // \if/\elif/\else/\endif: 任何分支状态下都要处理 (跟踪嵌套) ; 其余在非活动分支跳过
        if (item.kind === 'meta' && isConditional(item.text)) {
          cond.handle(item.text, (expr) => varIsOn(interpolate(expr, vars).trim()));
          continue;
        }
        if (!cond.executing()) continue;
        // 内联 \copy ... from stdin: 用 extractItems 吞下的脚本数据 (item.data) , 不读 process.stdin
        if (item.kind === 'copy-stdin') {
          await ensureOpen();
          const msg = await runCopy(conn, parseCopy(item.text), autoCommit, { inlineData: item.data });
          if (!opts.quiet) process.stderr.write(chalk.gray(msg + '\n'));
          continue;
        }
        if (item.kind === 'meta') {
          const text = item.text;
          // \copy 需要执行上下文 (连接 + 文件 IO) , 单独处理
          if (isCopyCommand(text)) {
            await ensureOpen();
            const msg = await runCopy(conn, parseCopy(text), autoCommit, {
              stdin: process.stdin,
              stdout: out,
            });
            if (!opts.quiet) process.stderr.write(chalk.gray(msg + '\n'));
            continue;
          }
          const include = parseIncludeCommand(text);
          if (include) {
            const depth = (item.depth ?? 0) + 1;
            if (depth > MAX_INCLUDE_DEPTH) {
              throw new Error(
                `\\${include.relative ? 'ir' : 'i'}: include nesting too deep (> ${MAX_INCLUDE_DEPTH}), possible cycle: ${include.file}`
              );
            }
            const file = resolveIncludeFile(include.file, item.sourceFile, include.relative);
            const nested = decodeIn(fs.readFileSync(file));
            const childItems = extractItems([{ text: nested, file }]).map((it) => ({ ...it, depth }));
            items.splice(i + 1, 0, ...childItems);
            continue;
          }
          // \set / \unset: 本地变量, 不送 DB, 绝不建连 (状态走 stderr, 不污染 -o/管道)
          if (isSetCommand(text)) {
            const { message } = applySetCommand(text, vars);
            if (!opts.quiet && message) process.stderr.write(chalk.gray(message + '\n'));
            continue;
          }
          // \getenv / \setenv: 环境变量 ↔ 本地变量, 不送 DB
          if (isEnvCommand(text)) {
            const { message } = applyEnvCommand(text, vars);
            if (!opts.quiet && message) process.stderr.write(chalk.gray(message + '\n'));
            continue;
          }
          // \prompt: 从 stdin 读一行存入变量 (提示走 stderr)
          if (isPromptCommand(text)) {
            const { text: ptext, name } = parsePrompt(text);
            vars.set(name, await readStdinLine(ptext));
            continue;
          }
          // \! \cd \echo \qecho: 客户端侧, 不送 DB
          if (isClientCommand(text)) {
            runClientCommand(text, out, vars);
            continue;
          }
          // \encoding [name]: 切输出字节编码 (有参纯本地, 不建连) ; 无参查库 charset 后显示
          if (isEncodingCommand(text)) {
            const name = parseEncodingArg(text);
            if (name) {
              setOutputEncoding(name);
              if (!opts.quiet) process.stderr.write(chalk.gray(`Output encoding: ${getOutputEncoding()}\n`));
            } else {
              await ensureOpen();
              const result = await runStatement(conn, encodingInfo(getOutputEncoding()), [], undefined, autoCommit);
              if (result.kind === 'query') await renderResult(result, opts.render, out);
            }
            continue;
          }
          const r = runMeta(text, { params: opts.params, config: opts.config });
          if (r.type === 'quit') break;
          if (r.type === 'text') {
            out.write(r.text + '\n');
            continue;
          }
          const echoHidden = varIsOn(vars.get('ECHO_HIDDEN'));
          // \d <table>: 多区块表结构 (列 + 索引 + 约束)
          if (r.type === 'describe') {
            await ensureOpen();
            await renderDescribe(
              conn,
              { owner: r.owner, name: r.name, verbose: r.verbose },
              opts.render,
              out,
              {
                autoCommit,
                echoSql: echoHidden
                  ? (sql) => process.stderr.write(chalk.gray(sql + '\n'))
                  : undefined,
              }
            );
            continue;
          }
          // query | source: 字典 SQL 不插值; ECHO_HIDDEN 时回显
          if (echoHidden) process.stderr.write(chalk.gray(r.sql + '\n'));
          await ensureOpen();
          const result = await runStatement(conn, r.sql, [], undefined, autoCommit);
          if (r.type === 'source') await writeSource(result, out, r.verbose);
          else if (result.kind === 'query') await renderResult(result, opts.render, out);
          continue;
        }
        if (item.kind === 'meta-sql') {
          if (item.sqlCount !== 1 || !item.sql.trim()) {
            throw new Error(`${item.text}: requires exactly one query in the query buffer`);
          }
          const tool = parseQueryTool(item.text);
          const sql = interpolate(item.sql, vars);
          if (echoesQueries(vars.get('ECHO'))) process.stderr.write(chalk.gray(sql + '\n'));
          await ensureOpen();
          if (tool.cmd === 'gset') {
            const msg = await runGset(conn, sql, vars, tool.arg ?? '', autoCommit);
            if (!opts.quiet) process.stderr.write(chalk.gray(msg + '\n'));
          } else {
            const result = await describeQuery(conn, sql, autoCommit);
            await renderResult(result, opts.render, out);
          }
          continue;
        }
        // 用户 SQL: 插值 (切分之后, 变量值里的 ; 不改写语句边界) + ECHO 回显
        const sql = interpolate(item.text, vars);
        if (echoesQueries(vars.get('ECHO'))) process.stderr.write(chalk.gray(sql + '\n'));
        await ensureOpen();
        const result = await runStatement(conn, sql, [], undefined, autoCommit);
        if (result.kind === 'query') {
          await renderResult(result, opts.render, out);
        } else if (!opts.quiet) {
          // DML/DDL 状态写 stderr, 保持 -o / 管道里只有数据
          process.stderr.write(chalk.gray(`${result.rowsAffected} row(s) affected\n`));
        }
      } catch (error) {
        printError(error, opts.verbose);
        exitCode = 1;
        // 默认出错继续 (对齐 psql ON_ERROR_STOP=off) ; 置 ON_ERROR_STOP 或 -1 单事务时首错即停.
        if (opts.singleTransaction || varIsOn(vars.get('ON_ERROR_STOP'))) break;
      }
    }

    // 脚本结束仍有未闭合的 \if (对齐 psql: 报错)
    if (cond.openDepth > 0) {
      printError(new Error('reached end of input without closing \\if'), opts.verbose);
      exitCode = 1;
    }

    // 单事务 (-1) : 全部成功则提交, 否则回滚
    if (opts.singleTransaction && opened) {
      try {
        if (exitCode === 0) await conn.raw().commit();
        else await conn.raw().rollback();
      } catch (error) {
        printError(error, opts.verbose);
        exitCode = 1;
      }
    }
  } finally {
    await conn.close();
    if (fileStream) {
      await new Promise<void>((resolve) => fileStream.end(resolve));
    } else if (pager) {
      await pager.done();
    }
  }

  return exitCode;
}

function parseIncludeCommand(text: string): { file: string; relative: boolean } | null {
  const m = text.match(/^\\(i|ir)\b\s*([\s\S]*)$/i);
  if (!m) return null;
  const file = stripIncludeQuotes(m[2].trim());
  if (!file) throw new Error(`\\${m[1]} requires a file path`);
  return { file, relative: m[1].toLowerCase() === 'ir' };
}

function stripIncludeQuotes(file: string): string {
  if (
    file.length >= 2 &&
    ((file[0] === "'" && file[file.length - 1] === "'") ||
      (file[0] === '"' && file[file.length - 1] === '"'))
  ) {
    return file.slice(1, -1);
  }
  return file;
}

function resolveIncludeFile(file: string, sourceFile: string | undefined, relative: boolean): string {
  if (!relative || path.isAbsolute(file)) return file;
  if (!sourceFile) return file;
  return path.join(path.dirname(sourceFile), file);
}

/**
 * 输出 \sf / \sv 的源码: 结果是单列文本 (视图一行 / 函数按行多行) ,
 * 逐行原样拼接 (ALL_SOURCE 各行自带换行) , 无表格装饰.
 */
export async function writeSource(
  result: Awaited<ReturnType<typeof runStatement>>,
  out: NodeJS.WritableStream,
  verbose = false
): Promise<void> {
  if (result.kind !== 'query') return;
  let text = '';
  let any = false;
  for await (const row of result.rows) {
    text += String(Object.values(row)[0] ?? '');
    any = true;
  }
  if (!any) {
    out.write('-- not found\n');
    return;
  }
  out.write(verbose ? numberSourceLines(text) : text + '\n');
}

/** \sf+ / \sv+: 给源码每行加行号 (行号右对齐补齐位宽, 对齐 psql 带行号视图) */
export function numberSourceLines(text: string): string {
  const lines = text.replace(/\n$/, '').split('\n');
  const width = String(lines.length).length;
  return lines.map((l, i) => `${String(i + 1).padStart(width)}  ${l}`).join('\n') + '\n';
}

function printError(error: unknown, verbose: boolean): void {
  if (error instanceof CliError) {
    const code = error.errCode !== undefined ? `[${error.errCode}] ` : '';
    process.stderr.write(chalk.red(`error: ${code}${error.message}\n`));
    if (error.hint) {
      process.stderr.write(chalk.yellow(`hint: ${error.hint}\n`));
    }
    if (verbose && error.cause instanceof Error && error.cause.stack) {
      process.stderr.write(chalk.gray(error.cause.stack + '\n'));
    }
  } else {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(chalk.red(`error: ${message}\n`));
    if (verbose && error instanceof Error && error.stack) {
      process.stderr.write(chalk.gray(error.stack + '\n'));
    }
  }
}

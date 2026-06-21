/**
 * 非交互执行器 - 聚合 -c / -f / stdin, 建连, 逐条执行并渲染
 *
 * 同时识别行首的反斜杠元命令 (\dt 等) , 分派到 meta 模块.
 */

import fs from 'fs';
import chalk from 'chalk';
import { Connection } from './core/connection';
import { runStatement } from './core/query-engine';
import { splitStatements } from './core/sql-splitter';
import { CliError } from './core/error-mapper';
import { renderResult } from './render';
import { createPager } from './render/pager';
import { isMetaCommand, runMeta } from './meta/registry';
import { renderDescribe } from './meta/describe';
import { isCopyCommand, parseCopy, runCopy } from './meta/copy';
import { isClientCommand, runClientCommand } from './meta/client';
import { CondStack, isConditional } from './core/cond';
import type { ServiceCatalog } from './config/service-display';
import {
  VarStore,
  interpolate,
  applySetCommand,
  isSetCommand,
  varIsOn,
  echoesQueries,
} from './core/vars';
import type { ConnectionParams, RenderOptions } from './core/types';

export interface RunOptions {
  params: ConnectionParams;
  /** 待执行的 SQL 文本块 (每块可含多条语句)  */
  sources: string[];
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

type Item = { kind: 'sql' | 'meta'; text: string };

/** 把来源拆成有序的 SQL / 元命令条目 (元命令以行为单位)  */
export function extractItems(sources: string[]): Item[] {
  const items: Item[] = [];
  let sqlBuf = '';
  const flush = () => {
    for (const sql of splitStatements(sqlBuf)) items.push({ kind: 'sql', text: sql });
    sqlBuf = '';
  };
  for (const src of sources) {
    for (const line of src.split('\n')) {
      if (isMetaCommand(line)) {
        flush();
        items.push({ kind: 'meta', text: line.trim() });
      } else {
        sqlBuf += line + '\n';
      }
    }
    // 每个来源 (每个 -c / 每个 -f 文件) 是独立的语句边界, 避免相邻 -c 被拼接
    flush();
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
    for (const item of items) {
      try {
        // \if/\elif/\else/\endif: 任何分支状态下都要处理 (跟踪嵌套) ; 其余在非活动分支跳过
        if (item.kind === 'meta' && isConditional(item.text)) {
          cond.handle(item.text, (expr) => varIsOn(interpolate(expr, vars).trim()));
          continue;
        }
        if (!cond.executing()) continue;
        if (item.kind === 'meta') {
          const text = item.text;
          // \copy 需要执行上下文 (连接 + 文件 IO) , 单独处理
          if (isCopyCommand(text)) {
            await ensureOpen();
            const msg = await runCopy(conn, parseCopy(text), autoCommit);
            if (!opts.quiet) process.stderr.write(chalk.gray(msg + '\n'));
            continue;
          }
          // \set / \unset: 本地变量, 不送 DB, 绝不建连 (状态走 stderr, 不污染 -o/管道)
          if (isSetCommand(text)) {
            const { message } = applySetCommand(text, vars);
            if (!opts.quiet && message) process.stderr.write(chalk.gray(message + '\n'));
            continue;
          }
          // \! \cd \echo \qecho: 客户端侧, 不送 DB
          if (isClientCommand(text)) {
            runClientCommand(text, out, vars);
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
          if (r.type === 'source') await writeSource(result, out);
          else if (result.kind === 'query') await renderResult(result, opts.render, out);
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

/**
 * 输出 \sf / \sv 的源码: 结果是单列文本 (视图一行 / 函数按行多行) ,
 * 逐行原样拼接 (ALL_SOURCE 各行自带换行) , 无表格装饰.
 */
async function writeSource(
  result: Awaited<ReturnType<typeof runStatement>>,
  out: NodeJS.WritableStream
): Promise<void> {
  if (result.kind !== 'query') return;
  let any = false;
  for await (const row of result.rows) {
    const v = Object.values(row)[0];
    out.write(String(v ?? ''));
    any = true;
  }
  out.write(any ? '\n' : '-- not found\n');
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

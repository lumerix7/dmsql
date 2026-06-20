/**
 * 非交互执行器 - 聚合 -c / -f / stdin，建连，逐条执行并渲染
 *
 * 同时识别行首的反斜杠元命令（\dt 等），分派到 meta 模块。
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
import { isCopyCommand, parseCopy, runCopy } from './meta/copy';
import { VarStore, interpolate, applySetCommand, isSetCommand } from './core/vars';
import type { ConnectionParams, RenderOptions } from './core/types';

export interface RunOptions {
  params: ConnectionParams;
  /** 待执行的 SQL 文本块（每块可含多条语句） */
  sources: string[];
  render: RenderOptions;
  outFile?: string;
  quiet: boolean;
  verbose: boolean;
  /** 是否允许分页（-P pager=off 关闭） */
  pager: boolean;
  /** -1：把全部语句包在一个事务里（成功提交/失败回滚） */
  singleTransaction: boolean;
}

type Item = { kind: 'sql' | 'meta'; text: string };

/** 把来源拆成有序的 SQL / 元命令条目（元命令以行为单位） */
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
    // 每个来源（每个 -c / 每个 -f 文件）是独立的语句边界，避免相邻 -c 被拼接
    flush();
  }
  return items;
}

/** 执行全部条目，返回进程退出码（0 成功 / 1 失败） */
export async function run(opts: RunOptions): Promise<number> {
  const fileStream = opts.outFile ? fs.createWriteStream(opts.outFile) : null;
  const pager = fileStream ? null : createPager(opts.pager, false);
  const out: NodeJS.WritableStream =
    fileStream ?? pager?.stream ?? process.stdout;

  // 惰性建连：纯文本元命令（\? \conninfo）无需连接数据库
  const conn = new Connection(opts.params);
  // psql 风格变量（\set / :var）：本地状态，随本次 run 存在，预种自动变量
  const vars = new VarStore(opts.params);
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
        // \copy 需要执行上下文（连接 + 文件 IO），单独处理
        if (item.kind === 'meta' && isCopyCommand(item.text)) {
          await ensureOpen();
          const msg = await runCopy(conn, parseCopy(item.text), opts.render, autoCommit);
          if (!opts.quiet) process.stderr.write(chalk.gray(msg + '\n'));
          continue;
        }
        // \set / \unset：本地变量，不送 DB，绝不建连（状态走 stderr，不污染 -o/管道）
        if (item.kind === 'meta' && isSetCommand(item.text)) {
          const { message } = applySetCommand(item.text, vars);
          if (!opts.quiet && message) process.stderr.write(chalk.gray(message + '\n'));
          continue;
        }
        const raw = item.kind === 'meta' ? resolveMeta(item.text, opts, out) : item.text;
        if (raw === null) break; // \q
        if (raw === '') continue; // 纯文本元命令已直接输出
        // 仅对用户 SQL 插值：\dt 等字典生成的 SQL 不插值，避免表名含 : 被误替换。
        // 插值在切分之后（extractItems 已按 ; 拆好），变量值里的 ; 不会改写语句边界。
        const sql = item.kind === 'sql' ? interpolate(raw, vars) : raw;
        await ensureOpen();
        const result = await runStatement(conn, sql, [], undefined, autoCommit);
        if (result.kind === 'query') {
          await renderResult(result, opts.render, out);
        } else if (!opts.quiet) {
          // DML/DDL 状态写 stderr，保持 -o / 管道里只有数据
          process.stderr.write(chalk.gray(`${result.rowsAffected} row(s) affected\n`));
        }
      } catch (error) {
        printError(error, opts.verbose);
        exitCode = 1;
        break; // 首个错误即停（M4 可加 ON_ERROR_STOP 开关）
      }
    }

    // 单事务（-1）：全部成功则提交，否则回滚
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
 * 处理元命令：
 * - query → 返回要执行渲染的 SQL
 * - text  → 直接写出，返回 '' 表示无需执行
 * - quit  → 返回 null 表示停止
 */
function resolveMeta(
  text: string,
  opts: RunOptions,
  out: NodeJS.WritableStream
): string | null {
  const r = runMeta(text, { params: opts.params });
  if (r.type === 'query') return r.sql;
  if (r.type === 'quit') return null;
  out.write(r.text + '\n');
  return '';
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

/**
 * 交互式 REPL (psql 风格)
 *
 * - 多行累积: SQL 以 ; 结束, 未结束显示续行提示符
 * - 元命令: \d* 走字典查询; \timing \x \pset \set \c \i \e 为有状态/交互命令
 * - Tab 补全: 关键字 + 表名缓存 + 元命令 + 连接别名
 * - 历史: ~/.dm_history
 */

import readline from 'readline';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import chalk from 'chalk';
import { Connection } from '../core/connection';
import { runStatement } from '../core/query-engine';
import { splitWithRemainder, splitStatements } from '../core/sql-splitter';
import { extractItems } from '../runner';
import { CliError } from '../core/error-mapper';
import { renderResult } from '../render';
import { runMeta } from '../meta/registry';
import { parseCopy, runCopy } from '../meta/copy';
import { VarStore, interpolate, applySetCommand } from '../core/vars';
import { applyPset } from './pset';
import {
  SQL_KEYWORDS,
  META_COMMANDS,
  makeReadlineCompleter,
  type CompletionSources,
} from './completer';
import type { ConfigManager } from '../config/config-manager';
import type { ConnectionParams, RenderOptions } from '../core/types';

const HISTORY_FILE = path.join(os.homedir(), '.dm_history');

/** psql 风格的 help 总览 (详细元命令列表见 \?)  */
const HELP_INTRO = [
  'You are using dmsql, the command-line interface to DM (Dameng).',
  'Type:  \\? for help with meta-commands',
  '       terminate with semicolon to execute query',
  '       \\q to quit',
].join('\n');

export interface ReplDeps {
  config: ConfigManager;
  params: ConnectionParams;
  render: RenderOptions;
  /** 连接标签 (命名连接别名或用户名) , 作为提示符在无 schema 时的回退, 及 \conninfo 显示 */
  label: string;
  /** 客户端版本号 (REPL 首行, 对齐 psql 版本行) */
  clientVersion: string;
}

export async function runRepl(deps: ReplDeps): Promise<number> {
  let params = deps.params;
  let label = deps.label;
  let render = deps.render;
  let timing = false;
  // 提示符角色字符: 超管 (SYSDBA) 用 '#', 普通用户用 '>' (对齐 psql)
  let promptChar: '>' | '#' = isSuperuser(params.user) ? '#' : '>';

  // psql 风格变量 (\set / :var) : 随 REPL 会话存在, 预种自动变量, \c 切换后重种
  const vars = new VarStore(params);

  let conn = new Connection(params);
  let opened = false;
  let tableCache: string[] = [];
  const aliasList = deps.config.serviceNames();

  const refreshTableCache = async (): Promise<void> => {
    try {
      const owner = (params.schema || params.user).toUpperCase();
      const result = await runStatement(
        conn,
        `SELECT TABLE_NAME FROM ALL_TABLES WHERE OWNER = '${owner}'`
      );
      if (result.kind === 'query') {
        const names: string[] = [];
        for await (const row of result.rows) {
          const v = row['TABLE_NAME'];
          if (typeof v === 'string') names.push(v);
        }
        tableCache = names;
      }
    } catch {
      tableCache = [];
    }
  };

  const ensureOpen = async () => {
    if (!opened) {
      await conn.open();
      opened = true;
      await refreshTableCache();
    }
  };

  const getSources = (): CompletionSources => ({
    keywords: SQL_KEYWORDS,
    metaCommands: META_COMMANDS,
    tables: tableCache,
    aliases: aliasList,
  });

  // 进入 REPL 前先建连 (对齐 psql: 连不上直接报错退出) , 并取服务器版本用于首行
  let serverVersion = '';
  try {
    await ensureOpen();
    try {
      const vr = await runStatement(conn, 'SELECT BANNER FROM V$VERSION');
      if (vr.kind === 'query') {
        for await (const row of vr.rows) {
          serverVersion = String(row['BANNER'] ?? '').trim();
          break;
        }
      }
    } catch {
      // 取版本失败不阻断 REPL
    }
  } catch (error) {
    printError(error);
    return 1;
  }

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    completer: makeReadlineCompleter(getSources),
    historySize: 1000,
  });
  loadHistory(rl);

  printWelcome(deps.clientVersion, serverVersion);

  let buffer = '';
  // 提示符主体显示当前 schema (对齐 psql 显示当前库名 %/); DM 无独立 database, schema 即类比.
  // 回退顺序 schema → service 名 → user (未指定 schema 时, DM 默认 current_schema = 登录用户).
  const setPrompt = () =>
    rl.setPrompt(promptFor(params.schema || label, buffer.length > 0, promptChar));

  setPrompt();
  rl.prompt();

  return await new Promise<number>((resolve) => {
    rl.on('line', async (line) => {
      rl.pause();
      try {
        await handleLine(line);
      } catch (error) {
        printError(error);
        buffer = '';
      }
      // \q 等已在 handleLine 里关闭 readline: 不再 resume/prompt, 避免 use-after-close
      //  (Interface 运行时有 closed, 但 @types/node 未声明, 故断言)
      if ((rl as { closed?: boolean }).closed) return;
      setPrompt();
      rl.resume();
      rl.prompt();
    });

    rl.on('close', async () => {
      saveHistory(rl);
      await conn.close();
      process.stdout.write('\n');
      resolve(0);
    });

    async function handleLine(line: string): Promise<void> {
      // psql 风格: help (可带参数, 忽略) → 显示总览帮助 (详细元命令见 \?)
      const helpCmd = line.trim().toLowerCase();
      if (buffer.length === 0 && (helpCmd === 'help' || helpCmd.startsWith('help '))) {
        process.stdout.write(chalk.gray(HELP_INTRO + '\n'));
        return;
      }
      // 空 buffer 下的元命令 (整行)
      if (buffer.length === 0 && line.trimStart().startsWith('\\')) {
        const stop = await handleMeta(line.trim());
        if (stop) rl.close();
        return;
      }

      buffer += (buffer ? '\n' : '') + line;
      const { statements, remainder } = splitWithRemainder(buffer);
      for (const sql of statements) {
        if (sql.trim()) await execSql(sql);
      }
      buffer = remainder.trim() ? remainder : '';
    }

    async function execSql(sql: string): Promise<void> {
      // 插值在切分之后 (splitWithRemainder 已按 ; 拆好) , 变量值里的 ; 不会改写边界.
      // execSql 是 REPL 所有 SQL 的唯一汇聚点, 覆盖 handleLine / \i / \e.
      const interp = interpolate(sql, vars);
      await ensureOpen();
      const start = Date.now();
      const result = await runStatement(conn, interp);
      if (result.kind === 'query') {
        await renderResult(result, render, process.stdout);
      } else {
        process.stdout.write(chalk.gray(`${result.rowsAffected} row(s) affected\n`));
      }
      if (timing) {
        process.stdout.write(chalk.gray(`Time: ${Date.now() - start} ms\n`));
      }
    }

    /** 处理元命令, 返回 true 表示退出 REPL */
    async function handleMeta(input: string): Promise<boolean> {
      const body = input.replace(/^\\/, '');
      const parts = body.split(/\s+/);
      const cmd = parts[0] ?? '';
      const arg = parts.slice(1).join(' ').trim() || undefined;

      switch (cmd) {
        case 'q':
        case 'quit':
          return true;
        case 'timing':
          timing = arg === undefined ? !timing : /^(on|true|1|yes)$/i.test(arg);
          process.stdout.write(chalk.gray(`timing: ${timing ? 'on' : 'off'}\n`));
          return false;
        case 'x':
        case 'pset': {
          // \x [on|off]  或  \pset key [val]
          const key = cmd === 'x' ? 'expanded' : parts[1] ?? '';
          const val = cmd === 'x' ? parts[1] : parts[2];
          const r = applyPset(render, key, val);
          render = r.render;
          process.stdout.write(chalk.gray(r.message + '\n'));
          return false;
        }
        case 'set':
        case 'unset': {
          // \set [name [value]] / \unset name —— 本地变量, 不送 DB
          const { message } = applySetCommand(input, vars);
          process.stdout.write(chalk.gray(message + '\n'));
          return false;
        }
        case 'c':
        case 'connect':
          await switchConnection(arg);
          return false;
        case 'copy': {
          await ensureOpen();
          const msg = await runCopy(conn, parseCopy(input), render);
          process.stdout.write(chalk.gray(msg + '\n'));
          return false;
        }
        case 'i':
          await runScriptFile(arg);
          return false;
        case 'e':
          await editAndRun();
          return false;
        default: {
          // 字典/文本类元命令交给 runMeta
          const r = runMeta(input, { params });
          if (r.type === 'quit') return true;
          if (r.type === 'text') {
            process.stdout.write(r.text + '\n');
            return false;
          }
          await ensureOpen();
          const result = await runStatement(conn, r.sql);
          if (result.kind === 'query') await renderResult(result, render, process.stdout);
          return false;
        }
      }
    }

    async function switchConnection(alias?: string): Promise<void> {
      if (!alias) {
        process.stdout.write(chalk.gray(conninfoText(params, label) + '\n'));
        return;
      }
      const next = deps.config.resolveConnection({ service: alias });
      const newConn = new Connection(next);
      await newConn.open();
      await conn.close();
      conn = newConn;
      opened = true;
      params = next;
      vars.reseedAuto(params);
      label = alias;
      promptChar = isSuperuser(params.user) ? '#' : '>';
      await refreshTableCache();
      process.stdout.write(chalk.green(`switched to service "${alias}"\n`));
    }

    async function runScriptFile(file?: string): Promise<void> {
      if (!file) throw new Error('\\i requires a file path');
      const text = fs.readFileSync(file, 'utf8');
      // 与非交互 -f 一致: 脚本里可混 SQL 与元命令 (含 \copy)
      for (const item of extractItems([text])) {
        if (item.kind === 'meta') {
          const stop = await handleMeta(item.text);
          if (stop) {
            rl.close();
            return;
          }
        } else if (item.text.trim()) {
          await execSql(item.text);
        }
      }
    }

    async function editAndRun(): Promise<void> {
      const editor = process.env.EDITOR || process.env.VISUAL || 'vi';
      const tmp = path.join(os.tmpdir(), `dmsql-edit-${process.pid}.sql`);
      fs.writeFileSync(tmp, buffer);
      spawnSync(editor, [tmp], { stdio: 'inherit' });
      const edited = fs.readFileSync(tmp, 'utf8');
      fs.unlinkSync(tmp);
      buffer = '';
      for (const sql of splitStatements(edited)) {
        if (sql.trim()) await execSql(sql);
      }
    }
  });
}

/** DM 的超管即 SYSDBA (对齐 psql: 超管提示符用 '#', 普通用户用 '>')  */
function isSuperuser(user: string): boolean {
  return user.toUpperCase() === 'SYSDBA';
}

function promptFor(label: string, continuation: boolean, char: '>' | '#'): string {
  return `${label}${continuation ? '-' : '='}${char} `;
}

/** 错误输出 (REPL 内与建连失败共用)  */
function printError(error: unknown): void {
  if (error instanceof CliError) {
    const code = error.errCode !== undefined ? `[${error.errCode}] ` : '';
    process.stdout.write(chalk.red(`error: ${code}${error.message}\n`));
    if (error.hint) process.stdout.write(chalk.yellow(`hint: ${error.hint}\n`));
  } else {
    const msg = error instanceof Error ? error.message : String(error);
    process.stdout.write(chalk.red(`error: ${msg}\n`));
  }
}

function conninfoText(p: ConnectionParams, label: string): string {
  const schema = p.schema ? `, schema=${p.schema}` : '';
  return `service "${label}": ${p.user}@${p.host}:${p.port}${schema}`;
}

/** 对齐 psql: 首行客户端+服务器版本, 次行帮助提示 */
function printWelcome(clientVersion: string, serverVersion: string): void {
  const server = serverVersion ? `, server ${serverVersion}` : '';
  process.stdout.write(
    chalk.cyan(`dmsql (${clientVersion}${server})\n`) +
      chalk.gray('Type "help" for help.\n')
  );
}

function loadHistory(rl: readline.Interface): void {
  try {
    const lines = fs.readFileSync(HISTORY_FILE, 'utf8').split('\n').filter(Boolean);
    // readline 历史为倒序 (最新在前)
    (rl as unknown as { history: string[] }).history = lines.reverse();
  } catch {
    // 无历史文件
  }
}

function saveHistory(rl: readline.Interface): void {
  try {
    const hist = (rl as unknown as { history: string[] }).history;
    const lines = [...hist].reverse().slice(-1000).join('\n');
    fs.writeFileSync(HISTORY_FILE, lines + '\n');
  } catch {
    // 忽略写入失败
  }
}

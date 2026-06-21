/**
 * 交互式 REPL (psql 风格)
 *
 * - 多行累积: SQL 以 ; 结束, 未结束显示续行提示符
 * - 元命令: \d* 走字典查询; \timing \x \pset \set \c \i \e 为有状态/交互命令
 * - Tab 补全: 关键字 + 表名缓存 + 元命令 + 连接别名
 * - 历史: ~/.dmsql_history
 */

import readline from 'readline';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn, spawnSync } from 'child_process';
import chalk from 'chalk';
import { Connection } from '../core/connection';
import { runStatement } from '../core/query-engine';
import { splitWithRemainder, splitStatements } from '../core/sql-splitter';
import { extractItems, writeSource, MAX_INCLUDE_DEPTH } from '../runner';
import { CliError } from '../core/error-mapper';
import { renderResult } from '../render';
import { runMeta } from '../meta/registry';
import { renderDescribe } from '../meta/describe';
import { assertCopyAllowedInRepl, parseCopy, runCopy } from '../meta/copy';
import { describeQuery, parseQueryTool, runGset } from '../meta/query-tools';
import {
  VarStore,
  interpolate,
  applySetCommand,
  applyEnvCommand,
  isEnvCommand,
  varIsOn,
  echoesQueries,
  resolveHistSize,
  DEFAULT_HIST_SIZE,
} from '../core/vars';
import { CondStack, isConditional } from '../core/cond';
import { isClientCommand, runClientCommand } from '../meta/client';
import { parsePrompt } from '../meta/prompt';
import { encodingInfo, showFunction, showView, buildEditTemplate } from '../meta/catalog';
import {
  isEncodingCommand,
  parseEncodingArg,
  setOutputEncoding,
  getOutputEncoding,
  decodeIn,
  encodeOut,
} from '../core/encoding';
import { planConnect } from './connect-plan';
import { shouldReusePassword } from './password-plan';
import { renderServices } from '../config/service-display';
import { lookupDmpass } from '../util/dmpass';
import { passwordPrompt } from '../util/prompt';
import { applyPset, describePset } from './pset';
import {
  SQL_KEYWORDS,
  META_COMMANDS,
  makeReadlineCompleter,
  type CompletionSources,
} from './completer';
import type { ConfigManager } from '../config/config-manager';
import type { ConnectionParams, RenderOptions } from '../core/types';

const HISTORY_FILE = path.join(os.homedir(), '.dmsql_history');

/**
 * node readline 的 historySize 创建后不可写 (v24 实测: 赋值被忽略) ,
 * 无法跟随运行时 `\set HISTSIZE`. 故用 MAX_SAFE_INTEGER 中立化 node 自带裁剪
 * (historySize 仅作 `>` 比较阈值, 不预分配 - 实测安全) , 实际 stifle 由
 * stifleHistory() 在 line 钩子按 HISTSIZE 实时执行 (含任意调大场景) .
 */
const NODE_HISTORY_NEUTRALIZER = Number.MAX_SAFE_INTEGER;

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
  /** -v/--variable 等预置变量 (含 ECHO / ECHO_HIDDEN / ON_ERROR_STOP 等控制变量)  */
  initialVars?: Record<string, string>;
}

export async function runRepl(deps: ReplDeps): Promise<number> {
  let params = deps.params;
  let label = deps.label;
  let render = deps.render;
  let timing = false;
  let pagerOn = true; // \pset pager: 结果接入 $PAGER (默认 less -FSRX), 对齐 psql
  // \o 重定向的查询输出目标 (null = stdout) : 文件或 |shell 管道; lastSql 供 \watch / \g 复用
  let queryOut: OutTarget | null = null;
  let lastSql = '';
  let currentScriptFile: string | undefined;
  let scriptDepth = 0; // \i/\ir 嵌套深度, 防自引用/环 (见 MAX_INCLUDE_DEPTH)
  // \prompt 待答: 下一行整体作为答案存入该变量 (走主 line 循环, 避免 rl.question 竞态)
  let pendingPrompt: { name: string; text: string } | null = null;
  let watching = false; // \watch 进行中: 忽略 line 事件, 靠 rl 'SIGINT' 退出
  let queryCancel: (() => void) | null = null;
  const cond = new CondStack(); // \if/\elif/\else/\endif 条件栈
  const qout = (): NodeJS.WritableStream => queryOut?.stream ?? process.stdout;

  /**
   * 把一次渲染接入分页器: 仅当输出是终端, pager 开启, 且不在 \watch 中时,
   * 先渲染到临时文件再用 $PAGER 打开 (文件作参数, 键盘留给 pager, 不与 readline 抢 stdin;
   * 同步 spawn, 与 \e/\! 一致) ; 否则直接渲染到 target.
   */
  const paged = async (
    doRender: (o: NodeJS.WritableStream) => Promise<unknown>,
    target: NodeJS.WritableStream
  ): Promise<void> => {
    if (target !== process.stdout || !process.stdout.isTTY || !pagerOn || watching) {
      await doRender(target);
      return;
    }
    const tmp = path.join(os.tmpdir(), `dmsql-page-${process.pid}.txt`);
    const ws = fs.createWriteStream(tmp);
    try {
      await doRender(ws);
      await new Promise<void>((r) => ws.end(() => r()));
      runPager(tmp);
    } finally {
      try {
        fs.unlinkSync(tmp);
      } catch {
        /* 忽略清理失败 */
      }
    }
  };
  // 提示符角色字符: 超管 (SYSDBA) 用 '#', 普通用户用 '>' (对齐 psql)
  let promptChar: '>' | '#' = isSuperuser(params.user) ? '#' : '>';

  // psql 风格变量 (\set / :var) : 随 REPL 会话存在, 预种自动变量, \c 切换后重种;
  // 再叠加 -v/--variable 等 CLI 预置变量 (覆盖自动变量) .
  const vars = new VarStore(params);
  // HISTSIZE: 配置 history.size 预种, -v/--set (initialVars) 可覆盖; 运行时 \set 实时生效 (对齐 psql)
  vars.set('HISTSIZE', String(deps.config.historySize() ?? DEFAULT_HIST_SIZE));
  if (deps.initialVars) {
    for (const [k, v] of Object.entries(deps.initialVars)) vars.set(k, v);
  }

  let conn = new Connection(params);
  let opened = false;
  let tableCache: string[] = [];
  let viewCache: string[] = []; // \dv/\sv/\ev 补全用 (当前 schema 的视图)
  let functionCache: string[] = []; // \sf/\ef/\df 补全用 (当前 schema 的函数/过程)
  let schemaCache: string[] = []; // \c <tgt> 补全用; ALL_USERS 实例级, 不随当前 schema 变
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

  const refreshViewCache = async (): Promise<void> => {
    try {
      const owner = (params.schema || params.user).toUpperCase();
      const result = await runStatement(
        conn,
        `SELECT VIEW_NAME FROM ALL_VIEWS WHERE OWNER = '${owner}'`
      );
      if (result.kind === 'query') {
        const names: string[] = [];
        for await (const row of result.rows) {
          const v = row['VIEW_NAME'];
          if (typeof v === 'string') names.push(v);
        }
        viewCache = names;
      }
    } catch {
      viewCache = [];
    }
  };

  const refreshFunctionCache = async (): Promise<void> => {
    try {
      const owner = (params.schema || params.user).toUpperCase();
      const result = await runStatement(
        conn,
        `SELECT DISTINCT OBJECT_NAME FROM ALL_OBJECTS WHERE OWNER = '${owner}' AND OBJECT_TYPE IN ('FUNCTION','PROCEDURE')`
      );
      if (result.kind === 'query') {
        const names: string[] = [];
        for await (const row of result.rows) {
          const v = row['OBJECT_NAME'];
          if (typeof v === 'string') names.push(v);
        }
        functionCache = names;
      }
    } catch {
      functionCache = [];
    }
  };

  const refreshSchemaCache = async (): Promise<void> => {
    try {
      const result = await runStatement(conn, 'SELECT USERNAME FROM ALL_USERS');
      if (result.kind === 'query') {
        const names: string[] = [];
        for await (const row of result.rows) {
          const v = row['USERNAME'];
          if (typeof v === 'string') names.push(v);
        }
        schemaCache = names;
      }
    } catch {
      schemaCache = [];
    }
  };

  const ensureOpen = async () => {
    if (!opened) {
      const opening = conn;
      await opening.open();
      if (conn !== opening) {
        await opening.close();
        return;
      }
      opened = true;
      await refreshTableCache();
      await refreshViewCache();
      await refreshFunctionCache();
      await refreshSchemaCache();
    }
  };

  const getSources = (): CompletionSources => ({
    keywords: SQL_KEYWORDS,
    metaCommands: META_COMMANDS,
    tables: tableCache,
    views: viewCache,
    functions: functionCache,
    schemas: schemaCache,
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
    historySize: NODE_HISTORY_NEUTRALIZER,
  });
  readline.emitKeypressEvents(process.stdin, rl);
  loadHistory(rl, vars);
  rl.pause(); // 暂停直到 .dmsqlrc 跑完, 再显示首个提示符

  printWelcome(deps.clientVersion, serverVersion);

  let buffer = '';
  // 提示符主体显示当前 schema (对齐 psql 显示当前库名 %/); DM 无独立 database, schema 即类比.
  // 回退顺序 schema → service 名 → user (未指定 schema 时, DM 默认 current_schema = 登录用户).
  const setPrompt = () =>
    rl.setPrompt(promptFor(params.schema || label, buffer.length > 0, promptChar));

  return await new Promise<number>((resolve) => {
    const onKeypress = (_str: string, key: readline.Key): void => {
      if (key.ctrl && key.name === 'd' && !(rl as { closed?: boolean }).closed) {
        buffer = '';
        clearReadlineInput(rl);
        rl.close();
      }
    };
    process.stdin.on('keypress', onKeypress);

    rl.on('line', async (line) => {
      if (watching) return; // \watch 期间忽略输入行 (仅 Ctrl-C 经 rl 'SIGINT' 生效); 也不裁剪历史
      rl.pause();
      try {
        await handleLine(line);
      } catch (error) {
        printError(error);
        buffer = '';
      }
      // node 已把本行记入 history; 在 handleLine 之后按 HISTSIZE 裁剪,
      // 使同一行的 \set HISTSIZE 即时生效 (无滞后) . 落盘的最终裁剪另由 saveHistory 保证.
      stifleHistory(rl, resolveHistSize(vars.get('HISTSIZE')));
      // \q 等已在 handleLine 里关闭 readline: 不再 resume/prompt, 避免 use-after-close
      //  (Interface 运行时有 closed, 但 @types/node 未声明, 故断言)
      if ((rl as { closed?: boolean }).closed) return;
      // \prompt 待答时把提示符换成提示文本, 否则用常规提示符
      if (pendingPrompt) rl.setPrompt(pendingPrompt.text);
      else setPrompt();
      rl.resume();
      rl.prompt();
    });

    rl.on('close', async () => {
      process.stdin.removeListener('keypress', onKeypress);
      saveHistory(rl, vars);
      if (queryOut) await queryOut.close();
      await conn.close();
      process.stdout.write('\n');
      resolve(0);
    });

    rl.on('SIGINT', () => {
      if (watching) return;
      if (queryCancel) {
        queryCancel();
        return;
      }
      buffer = '';
      clearReadlineInput(rl);
      process.stdout.write('^C\n');
      setPrompt();
      rl.prompt();
    });

    async function handleLine(line: string): Promise<void> {
      // \prompt 待答: 本行整体作为答案存入变量, 不解释为命令/SQL (对齐 psql)
      if (pendingPrompt) {
        vars.set(pendingPrompt.name, line);
        pendingPrompt = null;
        return;
      }
      // \if/\elif/\else/\endif: 任何分支状态下都要处理 (跟踪嵌套)
      if (isConditional(line)) {
        cond.handle(line.trim(), (expr) => varIsOn(interpolate(expr, vars).trim()));
        return;
      }
      // 非活动分支: 跳过该行 (SQL 与其它元命令都不执行)
      if (!cond.executing()) return;
      // psql 风格: help (可带参数, 忽略) → 显示总览帮助 (详细元命令见 \?)
      const helpCmd = line.trim().toLowerCase();
      if (buffer.length === 0 && (helpCmd === 'help' || helpCmd.startsWith('help '))) {
        process.stdout.write(chalk.gray(HELP_INTRO + '\n'));
        return;
      }
      // 行首反斜杠 = 元命令, 立即处理 (缓冲区交给 \g \p \r 等使用).
      // 但跳过处于未闭合字符串/标识符/块注释中的行 (避免把其中以 \ 开头的行误判为元命令).
      if (line.trimStart().startsWith('\\') && !inOpenQuoteOrComment(buffer)) {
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

    async function execSql(
      sql: string,
      execOpts: { out?: NodeJS.WritableStream; expanded?: boolean } = {}
    ): Promise<void> {
      // 插值在切分之后 (splitWithRemainder 已按 ; 拆好) , 变量值里的 ; 不会改写边界.
      // execSql 是 REPL 所有 SQL 的唯一汇聚点, 覆盖 handleLine / \i / \e / \g / \watch.
      const interp = interpolate(sql, vars);
      // ECHO=queries/all: 回显发往服务器的 SQL (走 stderr, 保持 stdout 仅数据)
      if (echoesQueries(vars.get('ECHO'))) {
        process.stderr.write(chalk.gray(interp + '\n'));
      }
      let canceled = false;
      let activeConn: Connection | null = null;
      const cancel = (): void => {
        if (canceled) return;
        canceled = true;
        process.stderr.write(chalk.gray('Cancel request sent; closing current connection\n'));
        const oldConn = activeConn ?? conn;
        if (oldConn === conn) {
          conn = new Connection(params);
          opened = false;
          tableCache = [];
          viewCache = [];
          functionCache = [];
        }
        void oldConn.close();
      };
      queryCancel = cancel;
      rl.resume();
      try {
        await ensureOpen();
        if (canceled) throw new Error('query canceled');
        activeConn = conn;
        lastSql = sql; // 供 \watch / \g 复用: 存插值前文本, 复跑时再插值 (避免二次替换)
        const start = Date.now();
        const result = await runStatement(activeConn, interp);
        if (canceled) throw new Error('query canceled');
        const out = execOpts.out ?? qout(); // \o 重定向 / \g 一次性文件
        // 写文件 (\o / \g file) 时关色, 避免 ANSI 码进文件; 走 stdout (可能经 pager) 保留色
        const toFile = out !== process.stdout;
        const r: RenderOptions = {
          ...render,
          ...(execOpts.expanded ? { expanded: true } : {}), // \gx 一次性扩展
          ...(toFile ? { color: false } : {}),
        };
        if (result.kind === 'query') {
          await paged((o) => renderResult(result, r, o), out);
        } else {
          process.stdout.write(chalk.gray(`${result.rowsAffected} row(s) affected\n`));
        }
        if (timing) {
          process.stdout.write(chalk.gray(`Time: ${Date.now() - start} ms\n`));
        }
      } catch (error) {
        if (canceled) throw new Error('query canceled');
        throw error;
      } finally {
        if (queryCancel === cancel) queryCancel = null;
        rl.pause();
      }
    }

    /** 处理元命令, 返回 true 表示退出 REPL */
    async function handleMeta(input: string): Promise<boolean> {
      // \! \cd \echo \qecho: 客户端侧, 不送 DB (\qecho 写当前查询输出流, 受 \o 影响)
      if (isClientCommand(input)) {
        runClientCommand(input, qout(), vars);
        return false;
      }
      // \getenv / \setenv: 环境变量 ↔ 本地变量, 不送 DB
      if (isEnvCommand(input)) {
        const { message } = applyEnvCommand(input, vars);
        process.stdout.write(chalk.gray(message + '\n'));
        return false;
      }
      // \encoding [name]: 切输出字节编码 (有参纯本地) ; 无参查库 charset 后显示
      if (isEncodingCommand(input)) {
        const name = parseEncodingArg(input);
        if (name) {
          setOutputEncoding(name);
          process.stdout.write(chalk.gray(`Output encoding: ${getOutputEncoding()}\n`));
        } else {
          await ensureOpen();
          const result = await runStatement(conn, encodingInfo(getOutputEncoding()));
          const rr: RenderOptions = qout() !== process.stdout ? { ...render, color: false } : render;
          if (result.kind === 'query') await paged((o) => renderResult(result, rr, o), qout());
        }
        return false;
      }

      const body = input.replace(/^\\/, '');
      const parts = body.split(/\s+/);
      const cmd = parts[0] ?? '';
      const arg = parts.slice(1).join(' ').trim() || undefined;

      switch (cmd) {
        case 'q':
        case 'quit':
          return true;
        case 'g':
        case 'gx': {
          // 执行当前查询缓冲 (空则复用上条) ; \gx 本次扩展显示; 可选输出到文件
          const sqlText = buffer.trim() || lastSql;
          buffer = '';
          if (!sqlText) {
            process.stdout.write(chalk.gray('(empty query buffer)\n'));
            return false;
          }
          const expanded = cmd === 'gx';
          if (arg) {
            // \g <file> 写文件; \g |cmd 把结果 pipe 给 shell 命令 (less/jq/wc)
            let target: OutTarget;
            try {
              target = await openOut(arg);
            } catch (error) {
              printError(error);
              return false;
            }
            try {
              for (const s of splitStatements(sqlText)) {
                if (s.trim()) await execSql(s, { out: target.stream, expanded });
              }
            } finally {
              await target.close();
            }
            process.stderr.write(chalk.gray(`(results -> ${arg})\n`));
          } else {
            for (const s of splitStatements(sqlText)) {
              if (s.trim()) await execSql(s, { expanded });
            }
          }
          return false;
        }
        case 'gexec': {
          // 执行查询缓冲, 把结果每个单元格当 SQL 顺序执行 (对齐 psql \gexec)
          const sqlText = buffer.trim() || lastSql;
          buffer = '';
          if (!sqlText) {
            process.stdout.write(chalk.gray('(empty query buffer)\n'));
            return false;
          }
          await ensureOpen();
          for (const s of splitStatements(sqlText)) {
            if (!s.trim()) continue;
            lastSql = s;
            const result = await runStatement(conn, interpolate(s, vars));
            if (result.kind !== 'query') continue;
            // 先物化所有单元格 (行内从左到右, 行间自上而下) , 再依次执行 (避免游标被 DDL 失效)
            const cmds: string[] = [];
            for await (const row of result.rows) {
              for (const v of Object.values(row)) {
                if (v !== null && v !== undefined && String(v).trim()) cmds.push(String(v));
              }
            }
            for (const c of cmds) {
              if (echoesQueries(vars.get('ECHO'))) process.stderr.write(chalk.gray(c + '\n'));
              const rr = await runStatement(conn, c);
              if (rr.kind === 'query') {
                await paged((o) => renderResult(rr, render, o), qout());
              } else {
                process.stdout.write(chalk.gray(`${rr.rowsAffected} row(s) affected\n`));
              }
            }
          }
          return false;
        }
        case 'gset':
        case 'gdesc': {
          const sqlText = buffer.trim() || lastSql;
          buffer = '';
          if (!sqlText) {
            process.stdout.write(chalk.gray('(empty query buffer)\n'));
            return false;
          }
          const statements = splitStatements(sqlText);
          if (statements.length !== 1) {
            throw new Error(`\\${cmd}: requires exactly one query in the query buffer`);
          }
          const only = statements[0]!;
          const sql = interpolate(only, vars);
          if (echoesQueries(vars.get('ECHO'))) process.stderr.write(chalk.gray(sql + '\n'));
          await ensureOpen();
          lastSql = only;
          if (cmd === 'gset') {
            const tool = parseQueryTool(input);
            const msg = await runGset(conn, sql, vars, tool.arg ?? '', true);
            process.stdout.write(chalk.gray(msg + '\n'));
          } else {
            const result = await describeQuery(conn, sql, true);
            const rr: RenderOptions = qout() !== process.stdout ? { ...render, color: false } : render;
            await paged((o) => renderResult(result, rr, o), qout());
          }
          return false;
        }
        case 'p': {
          const b = buffer.trim() ? buffer : lastSql;
          process.stdout.write((b || 'Query buffer is empty.') + '\n');
          return false;
        }
        case 'w': {
          // \w FILE -- 把当前查询缓冲 (空则上条) 写到文件
          if (!arg) throw new Error('\\w requires a file path');
          const content = buffer.trim() ? buffer : lastSql;
          if (!content.trim()) {
            process.stdout.write(chalk.gray('(empty query buffer)\n'));
            return false;
          }
          const file = stripScriptFileQuotes(arg);
          fs.writeFileSync(file, content.replace(/\n+$/, '') + '\n');
          process.stderr.write(chalk.gray(`(buffer -> ${file})\n`));
          return false;
        }
        case 's': {
          // \s [file] -- 无参显示历史 (最旧→最新) ; 有参把历史写文件
          const hist = (rl as unknown as { history?: string[] }).history ?? [];
          const ordered = [...hist].reverse(); // history 最新在前, 反转为最旧→最新
          if (arg) {
            const file = stripScriptFileQuotes(arg);
            fs.writeFileSync(file, ordered.length ? ordered.join('\n') + '\n' : '');
            process.stderr.write(chalk.gray(`(history -> ${file})\n`));
          } else {
            process.stdout.write(ordered.length ? ordered.join('\n') + '\n' : chalk.gray('(no history)\n'));
          }
          return false;
        }
        case 'r':
        case 'reset':
          buffer = '';
          process.stdout.write(chalk.gray('Query buffer reset (cleared).\n'));
          return false;
        case 'o': {
          // \o <file> 重定向查询输出到文件; \o |cmd 接管道 shell 命令; \o 无参回 stdout
          if (queryOut) {
            await queryOut.close();
            queryOut = null;
          }
          if (arg) {
            try {
              queryOut = await openOut(arg);
              process.stderr.write(chalk.gray(`(query output -> ${arg})\n`));
            } catch (error) {
              printError(error);
              process.stderr.write(chalk.gray('(query output -> stdout)\n'));
            }
          } else {
            process.stderr.write(chalk.gray('(query output -> stdout)\n'));
          }
          return false;
        }
        case 'watch':
          await watchQuery(arg ? Number(arg) : undefined);
          return false;
        case 'timing':
          timing = arg === undefined ? !timing : /^(on|true|1|yes)$/i.test(arg);
          process.stdout.write(chalk.gray(`timing: ${timing ? 'on' : 'off'}\n`));
          return false;
        case 'x':
        case 'pset': {
          // \x [on|off]  或  \pset key [val]
          const key = cmd === 'x' ? 'expanded' : parts[1] ?? '';
          const val = cmd === 'x' ? parts[1] : parts[2];
          if (cmd === 'pset' && !key) {
            process.stdout.write(chalk.gray(describePset(render, undefined, pagerOn) + '\n'));
            return false;
          }
          // pager 不是 RenderOption, REPL 本地状态, 单独处理 (对齐 psql \pset pager)
          if (key.toLowerCase() === 'pager') {
            pagerOn = val === undefined ? !pagerOn : /^(on|true|1|yes)$/i.test(val);
            process.stdout.write(chalk.gray(describePset(render, 'pager', pagerOn) + '\n'));
            return false;
          }
          if (
            cmd === 'pset' &&
            val === undefined &&
            !['expanded', 'x', 'tuples_only', 't'].includes(key.toLowerCase())
          ) {
            process.stdout.write(chalk.gray(describePset(render, key) + '\n'));
            return false;
          }
          const r = applyPset(render, key, val);
          render = r.render;
          process.stdout.write(chalk.gray(r.message + '\n'));
          return false;
        }
        case 'a': {
          // \a: 在 aligned 与 unaligned 间切换 (对齐 psql; 非 aligned 格式统一切到 aligned)
          const next = render.format === 'aligned' ? 'unaligned' : 'aligned';
          const r = applyPset(render, 'format', next);
          render = r.render;
          process.stdout.write(chalk.gray(r.message + '\n'));
          return false;
        }
        case 't': {
          // \t: 切换 tuples_only (= \pset tuples_only, 无值即 toggle)
          const r = applyPset(render, 'tuples_only', undefined);
          render = r.render;
          process.stdout.write(chalk.gray(r.message + '\n'));
          return false;
        }
        case 'f': {
          // \f [char]: 无参显示当前字段分隔符; 有参设之 (= \pset fieldsep)
          if (arg === undefined) {
            process.stdout.write(chalk.gray(describePset(render, 'fieldsep') + '\n'));
            return false;
          }
          const r = applyPset(render, 'fieldsep', arg);
          render = r.render;
          process.stdout.write(chalk.gray(r.message + '\n'));
          return false;
        }
        case 'set':
        case 'unset': {
          // \set [name [value]] / \unset name -- 本地变量, 不送 DB
          const { message } = applySetCommand(input, vars);
          process.stdout.write(chalk.gray(message + '\n'));
          return false;
        }
        case 'prompt': {
          // \prompt [text] name -- 置待答态; 下一行由 handleLine 作为答案存入变量
          const { text: ptext, name } = parsePrompt(input);
          pendingPrompt = { name, text: ptext ?? '' };
          return false;
        }
        case 'c':
        case 'connect':
          await switchConnection(arg);
          return false;
        case 'cservice':
          await switchService(arg);
          return false;
        case 'dservice':
          describeServices(arg);
          return false;
        case 'copy': {
          await ensureOpen();
          const spec = parseCopy(input);
          assertCopyAllowedInRepl(spec);
          const msg = await runCopy(conn, spec, true, {
            stdin: process.stdin,
            stdout: qout(),
          });
          process.stdout.write(chalk.gray(msg + '\n'));
          return false;
        }
        case 'i':
          await runScriptFile(arg, false);
          return false;
        case 'ir':
          await runScriptFile(arg, true);
          return false;
        case 'e':
          await editAndRun();
          return false;
        case 'ef':
          await editObject('function', arg);
          return false;
        case 'ev':
          await editObject('view', arg);
          return false;
        case 'password': {
          // \password [user]: 隐藏输入两次, 改密 (ALTER USER) ; 密码不上命令行/不进历史
          const target = arg || params.user;
          const pw1 = await askHidden(rl, `Enter new password for user "${target}": `);
          const pw2 = await askHidden(rl, 'Enter it again: ');
          if (pw1 !== pw2) {
            printError(new Error('passwords do not match'));
            return false;
          }
          if (!pw1) {
            printError(new Error('password is empty; aborted'));
            return false;
          }
          await ensureOpen();
          const q = (s: string): string => s.replace(/"/g, '""'); // 标识符引号转义
          await runStatement(conn, `ALTER USER "${q(target)}" IDENTIFIED BY "${q(pw1)}"`);
          process.stdout.write(chalk.gray(`password changed for user "${target}"\n`));
          return false;
        }
        default: {
          // 字典/文本/源码类元命令交给 runMeta
          const r = runMeta(input, { params, config: deps.config });
          if (r.type === 'quit') return true;
          if (r.type === 'text') {
            process.stdout.write(r.text + '\n');
            return false;
          }
          const echoHidden = varIsOn(vars.get('ECHO_HIDDEN'));
          // 写文件 (\o) 时关色, 避免 ANSI 码进文件; 走 stdout (可能经 pager) 保留色
          const rr: RenderOptions = qout() !== process.stdout ? { ...render, color: false } : render;
          // \d <table>: 多区块表结构 (列 + 索引 + 约束) , 受 \o 影响, 接入分页
          if (r.type === 'describe') {
            await ensureOpen();
            await paged(
              (o) =>
                renderDescribe(conn, { owner: r.owner, name: r.name, verbose: r.verbose }, rr, o, {
                  echoSql: echoHidden
                    ? (sql) => process.stderr.write(chalk.gray(sql + '\n'))
                    : undefined,
                }),
              qout()
            );
            return false;
          }
          // ECHO_HIDDEN=on: 回显 \d* 等元命令生成的字典 SQL
          if (echoHidden) {
            process.stderr.write(chalk.gray(r.sql + '\n'));
          }
          await ensureOpen();
          const result = await runStatement(conn, r.sql, [], undefined, true);
          if (r.type === 'source') {
            // \sf / \sv: 单列文本输出 (+ 变体带行号; 受 \o 影响, 接入分页) ; 复用 runner.writeSource
            if (result.kind === 'query') {
              await paged((o) => writeSource(result, o, r.verbose), qout());
            }
          } else if (result.kind === 'query') {
            await paged((o) => renderResult(result, rr, o), qout());
          }
          return false;
        }
      }
    }

    /** \watch: 每 sec 秒重跑上条查询, 直到 Ctrl-C */
    async function watchQuery(seconds?: number): Promise<void> {
      if (!lastSql) throw new Error('\\watch: no previous query to watch');
      const interval = Math.max(1, Number.isFinite(seconds) ? (seconds as number) : 2);
      const sql = lastSql;
      let stop = false;
      let wake: (() => void) | null = null;
      const onSig = (): void => {
        stop = true;
        if (wake) wake();
      };
      // readline raw 模式下 Ctrl-C 不发进程 SIGINT, 而是触发 rl 的 'SIGINT' 事件.
      // line 处理器在 await 期间已 pause, 需 resume 才能读到按键; watching 标志屏蔽误触发的 line.
      watching = true;
      rl.on('SIGINT', onSig);
      rl.resume();
      try {
        while (!stop) {
          process.stdout.write(
            chalk.gray(`--- ${new Date().toLocaleString()} (every ${interval}s, Ctrl-C to stop) ---\n`)
          );
          try {
            await execSql(sql);
          } catch (error) {
            printError(error);
          }
          if (stop) break;
          await new Promise<void>((res) => {
            const t = setTimeout(res, interval * 1000);
            wake = () => {
              clearTimeout(t);
              res();
            };
          });
          wake = null;
        }
      } finally {
        rl.removeListener('SIGINT', onSig);
        watching = false;
        rl.pause(); // 回到 line 处理器期望的 paused 状态
      }
    }

    /**
     * \c [target [user [host [port]]]] (对齐 psql, DM 化):
     *  - 无参: 显示当前连接信息
     *  - 单参且用户/主机不变: 仅 SET SCHEMA (不重连/不要密码)
     *  - 多参 (改了用户/主机/端口) : 重连; `-` 保留当前字段
     * 重连时密码: 同 host/port/user 复用当前 → service/config → ~/.dmpass → (TTY) 隐藏提示
     */
    /** \cservice <service>: 按配置的 service 重连 (dmsql 特有; psql 无对应) */
    async function switchService(alias?: string): Promise<void> {
      if (!alias) {
        const names = deps.config.serviceNames();
        process.stdout.write(
          chalk.gray(names.length ? `services: ${names.join(', ')}\n` : '(no services configured)\n')
        );
        return;
      }
      await reconnect(deps.config.resolveConnection({ service: alias }), alias);
    }

    /** \dservice [service]: 显示配置 service 的解析结果, 不连接数据库, 不显示密码. */
    function describeServices(alias?: string): void {
      process.stdout.write(chalk.gray(renderServices(deps.config, alias) + '\n'));
    }

    async function switchConnection(args?: string): Promise<void> {
      const plan = planConnect(args ?? '', params);
      if (plan.mode === 'info') {
        process.stdout.write(chalk.gray(conninfoText(params, label) + '\n'));
        return;
      }
      if (plan.mode === 'schema') {
        // 仅切 schema (当前连接 SET SCHEMA, 无需重连/密码)
        if (!plan.schema) {
          // \c - 且当前无 schema: 无可切, 仅回显当前连接
          process.stdout.write(chalk.gray(conninfoText(params, label) + '\n'));
          return;
        }
        await ensureOpen();
        await runStatement(conn, `SET SCHEMA "${plan.schema.replace(/"/g, '""')}"`);
        params = { ...params, schema: plan.schema };
        vars.reseedAuto(params);
        label = plan.schema;
        promptChar = isSuperuser(params.user) ? '#' : '>';
        await refreshTableCache();
        await refreshViewCache();
        await refreshFunctionCache();
        process.stdout.write(chalk.green(`schema is now "${plan.schema}"\n`));
        return;
      }
      // reconnect: 改了用户/主机/端口
      await reconnect(plan.params, plan.params.schema || plan.params.user);
    }

    /** 用新参数重连 (失败抛出 → 上层 catch, 旧连接保持) ; 解析密码后 open. */
    async function reconnect(next: ConnectionParams, newLabel: string): Promise<void> {
      if (shouldReusePassword(params, next)) {
        next.password = params.password;
      }
      if (next.password === undefined) {
        const r = lookupDmpass(next);
        if (r.warning) process.stderr.write(chalk.yellow(r.warning + '\n'));
        if (r.password !== undefined) next.password = r.password;
      }
      if (next.password === undefined && process.stdin.isTTY) {
        next.password = await askHidden(rl, passwordPrompt(next.user));
      }
      const newConn = new Connection(next);
      await newConn.open();
      await conn.close();
      conn = newConn;
      opened = true;
      params = next;
      vars.reseedAuto(params);
      label = newLabel;
      promptChar = isSuperuser(params.user) ? '#' : '>';
      await refreshTableCache();
      await refreshViewCache();
      await refreshFunctionCache();
      await refreshSchemaCache(); // 可能切到不同实例, schema 列表随之刷新 (SET SCHEMA 路径无需)
      process.stdout.write(
        chalk.green(
          `connected: ${params.user}@${params.host}:${params.port}` +
            (params.schema ? `, schema=${params.schema}` : '') +
            '\n'
        )
      );
    }

    async function runScriptFile(file?: string, relative = false): Promise<void> {
      if (!file) throw new Error(relative ? '\\ir requires a file path' : '\\i requires a file path');
      if (scriptDepth >= MAX_INCLUDE_DEPTH) {
        throw new Error(
          `\\${relative ? 'ir' : 'i'}: include nesting too deep (> ${MAX_INCLUDE_DEPTH}), possible cycle: ${file}`
        );
      }
      const resolved = resolveScriptFile(stripScriptFileQuotes(file), currentScriptFile, relative);
      const text = decodeIn(fs.readFileSync(resolved));
      // 与非交互 -f 一致: 脚本里可混 SQL 与元命令 (含 \copy).
      // 默认出错继续 (对齐 psql ON_ERROR_STOP=off); 置 ON_ERROR_STOP 时首错即停.
      const prevScript = currentScriptFile;
      currentScriptFile = resolved;
      scriptDepth++;
      try {
        for (const item of extractItems([{ text, file: resolved }])) {
          try {
            if (item.kind === 'copy-stdin') {
              // 内联 \copy ... from stdin: 用脚本吞下的数据 (不读终端 stdin)
              await ensureOpen();
              const msg = await runCopy(conn, parseCopy(item.text), true, { inlineData: item.data });
              process.stdout.write(chalk.gray(msg + '\n'));
            } else if (item.kind === 'meta') {
              const stop = await handleMeta(item.text);
              if (stop) {
                rl.close();
                return;
              }
            } else if (item.kind === 'meta-sql') {
              if (item.sqlCount !== 1 || !item.sql.trim()) {
                throw new Error(`${item.text}: requires exactly one query in the query buffer`);
              }
              const tool = parseQueryTool(item.text);
              const sql = interpolate(item.sql, vars);
              if (echoesQueries(vars.get('ECHO'))) process.stderr.write(chalk.gray(sql + '\n'));
              await ensureOpen();
              lastSql = item.sql;
              if (tool.cmd === 'gset') {
                const msg = await runGset(conn, sql, vars, tool.arg ?? '', true);
                process.stdout.write(chalk.gray(msg + '\n'));
              } else {
                const result = await describeQuery(conn, sql, true);
                const rr: RenderOptions = qout() !== process.stdout ? { ...render, color: false } : render;
                await paged((o) => renderResult(result, rr, o), qout());
              }
            } else if (item.text.trim()) {
              await execSql(item.text);
            }
          } catch (error) {
            printError(error);
            if (varIsOn(vars.get('ON_ERROR_STOP'))) return;
          }
        }
      } finally {
        currentScriptFile = prevScript;
        scriptDepth--;
      }
    }

    /** 预填 initial 到临时文件, 交 $EDITOR, 存盘后逐句执行 (\e / \ef / \ev 共用) */
    async function editTextAndRun(initial: string): Promise<void> {
      const editor = process.env.EDITOR || process.env.VISUAL || 'vi';
      const tmp = path.join(os.tmpdir(), `dmsql-edit-${process.pid}.sql`);
      // 与编辑器之间按当前终端编码对称 (gb18030 模式下写/读都用该编码)
      fs.writeFileSync(tmp, encodeOut(initial));
      spawnSync(editor, [tmp], { stdio: 'inherit' });
      const edited = decodeIn(fs.readFileSync(tmp));
      fs.unlinkSync(tmp);
      for (const sql of splitStatements(edited)) {
        if (sql.trim()) await execSql(sql);
      }
    }

    async function editAndRun(): Promise<void> {
      const initial = buffer;
      buffer = '';
      await editTextAndRun(initial);
    }

    /** 取单列源码文本 (\sf/\sv 的查询结果拼为一段) */
    async function fetchSourceText(sql: string): Promise<string> {
      await ensureOpen();
      const result = await runStatement(conn, sql, [], undefined, true);
      if (result.kind !== 'query') return '';
      let text = '';
      for await (const row of result.rows) text += String(Object.values(row)[0] ?? '');
      return text;
    }

    /**
     * \ef <func> / \ev <view>: 载入对象 DDL 到编辑器, 存盘后执行.
     * 具名但对象不存在 → 报错 (对齐 psql, 避免手滑打错名字静默新建) ; 无参 → 给骨架模板.
     */
    async function editObject(kind: 'function' | 'view', arg?: string): Promise<void> {
      const owner = (params.schema || params.user).toUpperCase();
      if (!arg) {
        // 无参: 骨架模板 (新建)
        await editTextAndRun(buildEditTemplate(kind, owner, kind === 'view' ? 'NEW_VIEW' : 'NEW_FUNC', ''));
        return;
      }
      const dot = arg.indexOf('.');
      const oOwner = dot >= 0 ? arg.slice(0, dot) : owner;
      const oName = dot >= 0 ? arg.slice(dot + 1) : arg;
      const source = await fetchSourceText(
        kind === 'view' ? showView(oOwner, oName) : showFunction(oOwner, oName)
      );
      if (!source.trim()) {
        const what = kind === 'view' ? 'view' : 'function/procedure';
        throw new Error(`${what} "${oOwner}.${oName}" not found`);
      }
      await editTextAndRun(buildEditTemplate(kind, oOwner, oName, source));
    }

    /** 启动: 先跑 .dmsqlrc (对齐 .psqlrc) , 再显示首个提示符 */
    async function startup(): Promise<void> {
      const rc = process.env.DMSQLRC || path.join(os.homedir(), '.dmsqlrc');
      try {
        fs.accessSync(rc, fs.constants.R_OK);
      } catch {
        setPrompt();
        rl.resume();
        rl.prompt();
        return;
      }
      try {
        await runScriptFile(rc, false);
      } catch (error) {
        printError(error); // rc 出错不阻断进入 REPL
      }
      setPrompt();
      rl.resume();
      rl.prompt();
    }

    void startup();
  });
}

/** DM 的超管即 SYSDBA (对齐 psql: 超管提示符用 '#', 普通用户用 '>')  */
function isSuperuser(user: string): boolean {
  return user.toUpperCase() === 'SYSDBA';
}

function promptFor(label: string, continuation: boolean, char: '>' | '#'): string {
  return `${label}${continuation ? '-' : '='}${char} `;
}

function clearReadlineInput(rl: readline.Interface): void {
  const mutable = rl as readline.Interface & { line?: string; cursor?: number };
  mutable.line = '';
  mutable.cursor = 0;
}

function stripScriptFileQuotes(file: string): string {
  if (
    file.length >= 2 &&
    ((file[0] === "'" && file[file.length - 1] === "'") ||
      (file[0] === '"' && file[file.length - 1] === '"'))
  ) {
    return file.slice(1, -1);
  }
  return file;
}

function resolveScriptFile(file: string, currentScriptFile: string | undefined, relative: boolean): string {
  if (!relative || path.isAbsolute(file)) return file;
  return currentScriptFile ? path.join(path.dirname(currentScriptFile), file) : file;
}

/**
 * 缓冲区是否停在未闭合上下文内 (单引号串 / 双引号标识符 / 块注释) ,
 * 决定下一行行首 `\` 是否当元命令. '' 与 "" 双写视为转义; -- 行注释到行尾即止, 不跨行.
 */
function inOpenQuoteOrComment(s: string): boolean {
  let inS = false; // 单引号字符串
  let inD = false; // 双引号标识符
  let inBlock = false; // 块注释 /* */
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inBlock) {
      if (c === '*' && s[i + 1] === '/') {
        inBlock = false;
        i++;
      }
      continue;
    }
    if (inS) {
      if (c === "'") {
        if (s[i + 1] === "'") i++; // 双写转义
        else inS = false;
      }
      continue;
    }
    if (inD) {
      if (c === '"') {
        if (s[i + 1] === '"') i++; // 双写转义
        else inD = false;
      }
      continue;
    }
    // 普通上下文
    if (c === "'") inS = true;
    else if (c === '"') inD = true;
    else if (c === '/' && s[i + 1] === '*') {
      inBlock = true;
      i++;
    } else if (c === '-' && s[i + 1] === '-') {
      // 行注释到行尾即止; 缓冲区按行累积, 行注释不跨行
      const nl = s.indexOf('\n', i + 2);
      if (nl === -1) break;
      i = nl;
    }
  }
  return inS || inD || inBlock;
}

/** 查询输出目标: 文件流或 |shell 管道; close() 收尾 (文件等 close, 管道 end+等子进程退出) */
interface OutTarget {
  stream: NodeJS.WritableStream;
  close: () => Promise<void>;
}

/** \o / \g 的参数: `|cmd` → 管道, 否则文件 (对齐 psql) */
function openOut(arg: string): Promise<OutTarget> {
  const a = arg.trim();
  if (a.startsWith('|')) return Promise.resolve(openOutPipe(a.slice(1).trim()));
  return openOutFile(a);
}

/**
 * 把查询输出 pipe 给 shell 命令 (经 sh -c, 与 \! 同等信任级别) . 命令的 stdout/stderr
 * 继承到终端; 我们写它的 stdin. close() 结束 stdin 并等子进程退出.
 */
function openOutPipe(cmd: string): OutTarget {
  const child = spawn(cmd, { shell: true, stdio: ['pipe', 'inherit', 'inherit'] });
  const stream = child.stdin!;
  stream.on('error', () => {}); // 吞 EPIPE: 命令可能提前退出 (如 head -1)
  let closing: Promise<void> | null = null;
  return {
    stream,
    close: () => {
      if (!closing) {
        closing = new Promise<void>((resolve) => {
          child.once('close', () => resolve());
          child.once('error', () => resolve());
          stream.end();
        });
      }
      return closing;
    },
  };
}

/**
 * 打开输出文件流, 并在 'open' 前就捕获打开错误 (路径不存在/无权限/是目录等) ,
 * 失败时 reject 而非让未监听的 'error' 事件崩溃整个 REPL 进程. 打开成功后再挂持久
 * error 处理器, 应对写入期出错 (如磁盘满) .
 */
function openOutFile(p: string): Promise<OutTarget> {
  return new Promise((resolve, reject) => {
    const ws = fs.createWriteStream(p);
    const onErr = (e: Error): void => reject(e);
    ws.once('error', onErr);
    ws.once('open', () => {
      ws.removeListener('error', onErr);
      ws.on('error', (e) => printError(e)); // 打开后出错不崩溃
      resolve({ stream: ws, close: () => endStream(ws) });
    });
  });
}

/**
 * 用 $PAGER (默认 less -FSRX) 同步打开一个文件. 文件作命令行参数, pager 自己从 /dev/tty
 * 读键盘, 不与 readline 抢 process.stdin; 同步执行期间 node 不读 stdin, 与 \e/\! 一致.
 * less -F 内容不足一屏时直出, -X 不清屏 (留在滚动历史) .
 */
function runPager(file: string): void {
  const cmdline = (process.env.PAGER && process.env.PAGER.trim()) || 'less -FSRX';
  const [cmd, ...args] = cmdline.split(/\s+/);
  try {
    spawnSync(cmd, [...args, file], { stdio: 'inherit' });
  } catch {
    // pager 不可用时回退: 直接把文件内容打到 stdout
    try {
      process.stdout.write(fs.readFileSync(file));
    } catch {
      /* 忽略 */
    }
  }
}

/**
 * 用 REPL 现有 rl 读一行 (用于 \prompt) . 必须先 resume: line 钩子内 rl 处于 paused,
 * 否则 question 不读输入而挂死. 待答期间 question 拦截行事件, 不重入 handleLine.
 */
/**
 * 用 REPL 现有 rl 提问并隐藏输入 (用于 \password) : 屏蔽击键回显, 并把可能记入历史的答案删除.
 * 在 line 钩子内调用安全: 待答期间 rl.question 拦截行事件, 不会重入 handleLine.
 */
function askHidden(rl: readline.Interface, prompt: string): Promise<string> {
  return new Promise((resolve) => {
    const rlAny = rl as unknown as {
      _writeToOutput: (s: string) => void;
      output: NodeJS.WritableStream;
      history?: string[];
    };
    const origWrite = rlAny._writeToOutput;
    const hist = rlAny.history;
    const before = Array.isArray(hist) ? hist.length : 0;
    rlAny._writeToOutput = (str: string): void => {
      if (str.includes(prompt)) rlAny.output.write(prompt); // 只回显提示串, 吞掉击键
    };
    rl.resume();
    rl.question(prompt, (answer: string) => {
      rlAny._writeToOutput = origWrite;
      // 删除可能被记入历史的密码行 (防泄漏到 ~/.dmsql_history)
      if (Array.isArray(hist) && hist.length > before) hist.splice(0, hist.length - before);
      process.stdout.write('\n');
      resolve(answer);
    });
  });
}

/** 结束并关闭写流, 等到真正 close (出错的流也会 close) , 已关闭则直接返回.  */
function endStream(ws: fs.WriteStream): Promise<void> {
  return new Promise((r) => {
    if (ws.destroyed || ws.closed) {
      r();
      return;
    }
    ws.once('close', () => r());
    ws.end();
  });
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
      chalk.gray('Type "help" for help.\n\n')
  );
}

function loadHistory(rl: readline.Interface, vars: VarStore): void {
  try {
    const n = resolveHistSize(vars.get('HISTSIZE'));
    if (n <= 0) return; // HISTSIZE=0: 不留历史 (注意 slice(-0) 会取全量, 必须特判)
    const lines = fs.readFileSync(HISTORY_FILE, 'utf8').split('\n').filter(Boolean);
    // 文件存为最旧→最新; slice(-n) 留最新 n 条, reverse 成最新在前 (readline 约定, 对齐 psql stifle)
    (rl as unknown as { history: string[] }).history = lines.slice(-n).reverse();
  } catch {
    // 无历史文件
  }
}

function saveHistory(rl: readline.Interface, vars: VarStore): void {
  try {
    const n = resolveHistSize(vars.get('HISTSIZE'));
    if (n <= 0) {
      fs.writeFileSync(HISTORY_FILE, ''); // HISTSIZE=0: 清空历史文件 (slice(-0) 会取全量, 必须特判)
      return;
    }
    const hist = (rl as unknown as { history: string[] }).history;
    // hist 最新在前; reverse→最旧在前, slice(-n) 留最新 n 条落盘 (FIFO 丢最旧)
    const lines = [...hist].reverse().slice(-n).join('\n');
    fs.writeFileSync(HISTORY_FILE, lines + '\n');
  } catch {
    // 忽略写入失败
  }
}

/** 内存层 stifle: rl.history 最新在前, 超过 n 则截断尾部 (丢最旧, FIFO, 对齐 psql readline).  */
function stifleHistory(rl: readline.Interface, n: number): void {
  const h = (rl as unknown as { history: string[] }).history;
  if (Array.isArray(h) && h.length > n) h.length = n;
}

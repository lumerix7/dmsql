/**
 * 入口 - 解析全局 flag, 分派非交互执行 (-c/-f/stdin) 或交互式 REPL.
 *
 * 无 SQL 来源且 stdin 为 TTY 时进入 REPL (M3); 否则聚合 -c/-f/stdin 执行后退出.
 */

import fs from 'fs';
import { Command, Option, InvalidArgumentError } from 'commander';
import chalk from 'chalk';
import { ConfigManager } from './config/config-manager';
import { run } from './runner';
import { runRepl } from './repl/shell';
import { promptPassword } from './util/prompt';
import { lookupDmpass } from './util/dmpass';
import type { OutputFormat, RenderOptions } from './core/types';

const VERSION = '0.1.0';

function parsePort(value: string): number {
  const n = parseInt(value, 10);
  if (Number.isNaN(n) || n < 1 || n > 65535) {
    throw new InvalidArgumentError('port must be a number between 1 and 65535');
  }
  return n;
}

function collect(value: string, prev: string[]): string[] {
  return prev.concat([value]);
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

const program = new Command();

program
  .name('dmsql')
  .description(chalk.cyan('DM (Dameng) database CLI (psql-style)'))
  .usage('[options] [SCHEMA [USERNAME]]')
  .version(VERSION, '-V, --version', 'show version')
  // 位置参数 (对齐 psql [DBNAME [USERNAME]], 但 DM 无独立 database, 首参即 schema):
  // --schema/-U flag 优先于位置参数
  .argument('[schema]', 'schema name (shorthand for --schema)')
  .argument('[username]', 'user name (shorthand for -U)')
  // Connection options
  .addOption(new Option('-h, --host <host>', 'database host').helpGroup('Connection options'))
  .addOption(
    new Option('-p, --port <port>', 'database port').argParser(parsePort).helpGroup('Connection options')
  )
  .addOption(new Option('-U, --username <user>', 'user name').helpGroup('Connection options'))
  .addOption(new Option('-W, --password', 'force password prompt').helpGroup('Connection options'))
  .addOption(
    new Option('-w, --no-password', 'never prompt for password').helpGroup('Connection options')
  )
  .addOption(
    new Option('--schema <schema>', 'schema to connect to (DM has no separate database)')
      .helpGroup('Connection options')
  )
  // psql 兼容别名: DM 无独立 database, -d/--database 会告警并归并到 schema (见 action)
  .addOption(
    new Option('-d, --database <schema>', 'DM has no separate database; alias for --schema (warns)')
      .helpGroup('Connection options')
  )
  .addOption(
    new Option('-C, --service <name>', 'use a named service from config').helpGroup('Connection options')
  )
  // General options
  .addOption(
    new Option('-c, --command <sql>', 'run SQL then exit (repeatable)')
      .argParser(collect)
      .default([])
      .helpGroup('General options')
  )
  .addOption(
    new Option('-f, --file <path>', 'run SQL script file (repeatable)')
      .argParser(collect)
      .default([])
      .helpGroup('General options')
  )
  .addOption(
    new Option('-1, --single-transaction', 'wrap all statements in one transaction')
      .default(false)
      .helpGroup('General options')
  )
  .addOption(new Option('-q, --quiet', 'quiet mode').default(false).helpGroup('General options'))
  .addOption(
    new Option('--verbose', 'verbose error output').default(false).helpGroup('General options')
  )
  // Output format options
  .addOption(new Option('-A, --no-align', 'unaligned output').helpGroup('Output format options'))
  .addOption(
    new Option('-t, --tuples-only', 'print rows only (no header/footer)')
      .default(false)
      .helpGroup('Output format options')
  )
  .addOption(
    new Option('-F, --field-separator <s>', 'field separator for unaligned output')
      .default('|')
      .helpGroup('Output format options')
  )
  .addOption(new Option('--csv', 'CSV output').default(false).helpGroup('Output format options'))
  .addOption(
    new Option(
      '-P, --pset <assignment>',
      'set print option key=val (format|null|fieldsep|tuples_only|border|linestyle|expanded|pager), repeatable'
    )
      .argParser(collect)
      .default([])
      .helpGroup('Output format options')
  )
  .addOption(
    new Option('-o, --output <file>', 'write results to file').helpGroup('Output format options')
  )
  .addOption(
    new Option('--no-color', 'disable colored output').helpGroup('Output format options')
  )
  .action(async (schemaArg, username, opts) => {
    const config = new ConfigManager();
    await config.load();

    // psql 兼容: -d/--database 在 DM 没有"独立库"语义, 告警并归并到 schema
    if (opts.database !== undefined) {
      process.stderr.write(
        chalk.yellow(
          `warning: DM has no separate database; mapping -d/--database "${opts.database}" to --schema.\n`
        )
      );
    }
    // schema 来源优先级: --schema flag > -d/--database (兼容) > 位置参数 > service > env
    const schema = opts.schema ?? opts.database ?? schemaArg;

    // 解析连接
    let params;
    try {
      params = config.resolveConnection({
        host: opts.host,
        port: opts.port,
        user: opts.username ?? username, // -U flag > 位置参数 > service > env > 默认
        schema,
        service: opts.service,
      });
    } catch (error) {
      process.stderr.write(
        chalk.red(`error: ${error instanceof Error ? error.message : String(error)}\n`)
      );
      process.exit(1);
    }

    // 密码 (对齐 psql) : -W 强制提示; -w 从不提示; 否则未解析到且在 TTY 时提示
    // commander: opts.password === true(-W) / false(-w) / undefined(默认)
    const forcePrompt = opts.password === true;
    const noPrompt = opts.password === false;
    if (forcePrompt) {
      params.password = await promptPassword(params.user);
    } else {
      // 未解析到密码 → 尝试 ~/.dmpass
      if (params.password === undefined) {
        const r = lookupDmpass(params);
        if (r.warning) process.stderr.write(chalk.yellow(r.warning + '\n'));
        if (r.password !== undefined) params.password = r.password;
      }
      // 仍无密码且允许提示且在 TTY → 提示输入
      if (params.password === undefined && !noPrompt && process.stdin.isTTY) {
        params.password = await promptPassword(params.user);
      }
    }

    // 收集 SQL 来源: -c、-f, 否则非 TTY 时读 stdin
    const sources: string[] = [];
    for (const sql of opts.command as string[]) sources.push(sql);
    for (const file of opts.file as string[]) {
      try {
        sources.push(fs.readFileSync(file, 'utf8'));
      } catch (error) {
        process.stderr.write(
          chalk.red(`error: cannot read file ${file}: ${error instanceof Error ? error.message : String(error)}\n`)
        );
        process.exit(1);
      }
    }
    if (sources.length === 0 && !process.stdin.isTTY) {
      const piped = await readStdin();
      if (piped.trim()) sources.push(piped);
    }

    // 渲染选项: 先取短 flag (-A/-t/-F/--csv) , 再用 -P pset 覆盖 (对齐 psql)
    const pset = parsePset(opts.pset as string[]);
    const render: RenderOptions = {
      format: resolveFormat(opts, pset),
      tuplesOnly: resolveTuplesOnly(opts, pset),
      fieldSeparator: pset.fieldsep ?? opts.fieldSeparator,
      nullStr: pset.null ?? '',
      color: Boolean(opts.color) && process.stdout.isTTY && !opts.output,
      border: resolveBorder(pset),
      lineStyle: resolveLineStyle(pset),
      expanded: isOn(pset.expanded),
    };

    // 无输入: TTY 进入 REPL (M3) ; 否则报错
    if (sources.length === 0) {
      if (process.stdin.isTTY) {
        const code = await runRepl({
          config,
          params,
          render: { ...render, color: Boolean(opts.color) && process.stdout.isTTY },
          label: opts.service || params.user,
          clientVersion: VERSION,
        });
        process.exit(code);
      }
      process.stderr.write(
        chalk.yellow('No SQL provided. Use -c "<sql>", -f <file>, or pipe via stdin.\n') +
          chalk.gray("Tip: quote V$ views with single quotes, e.g. dmsql -c 'select * from v$version'\n")
      );
      process.exit(1);
    }

    const code = await run({
      params,
      sources,
      render,
      outFile: opts.output,
      quiet: Boolean(opts.quiet),
      verbose: Boolean(opts.verbose),
      pager: pset.pager === undefined ? true : isOn(pset.pager),
      singleTransaction: Boolean(opts.singleTransaction),
    });
    process.exit(code);
  });

/** 解析 -P key=val 列表为 map (key 小写)  */
function parsePset(items: string[]): Record<string, string> {
  const map: Record<string, string> = {};
  for (const item of items) {
    const eq = item.indexOf('=');
    const key = (eq === -1 ? item : item.slice(0, eq)).trim().toLowerCase();
    const val = eq === -1 ? 'on' : item.slice(eq + 1);
    map[key] = val;
  }
  return map;
}

const FORMATS: OutputFormat[] = ['aligned', 'unaligned', 'csv', 'tsv', 'json'];

function resolveFormat(
  opts: Record<string, unknown>,
  pset: Record<string, string>
): OutputFormat {
  // 优先级: -P format=... > --csv > -A(unaligned) > 默认 aligned
  if (pset.format !== undefined) {
    const f = pset.format.toLowerCase();
    if (FORMATS.includes(f as OutputFormat)) return f as OutputFormat;
    throw new InvalidArgumentError(`unknown output format: ${f}`);
  }
  if (opts.csv) return 'csv';
  if (opts.align === false) return 'unaligned'; // commander: --no-align
  return 'aligned';
}

function resolveTuplesOnly(
  opts: Record<string, unknown>,
  pset: Record<string, string>
): boolean {
  if (pset.tuples_only !== undefined) return isOn(pset.tuples_only);
  return Boolean(opts.tuplesOnly);
}

function resolveBorder(pset: Record<string, string>): 0 | 1 | 2 {
  if (pset.border === undefined) return 1;
  const n = parseInt(pset.border, 10);
  if (n === 0 || n === 1 || n === 2) return n;
  throw new InvalidArgumentError(`border must be 0|1|2, got: ${pset.border}`);
}

function resolveLineStyle(pset: Record<string, string>): 'ascii' | 'unicode' {
  const v = (pset.linestyle ?? 'ascii').toLowerCase();
  if (v === 'ascii' || v === 'unicode') return v;
  throw new InvalidArgumentError(`linestyle must be ascii|unicode, got: ${pset.linestyle}`);
}

function isOn(v: string | undefined): boolean {
  return v !== undefined && /^(on|true|1|yes)$/i.test(v);
}

program.parseAsync(process.argv).catch((error) => {
  process.stderr.write(
    chalk.red(`error: ${error instanceof Error ? error.message : String(error)}\n`)
  );
  process.exit(1);
});

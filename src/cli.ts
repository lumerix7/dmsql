/**
 * 入口 - 解析全局 flag, 分派非交互执行 (-c/-f/stdin) 或交互式 REPL.
 *
 * 无 SQL 来源且 stdin 为 TTY 时进入 REPL (M3); 否则聚合 -c/-f/stdin 执行后退出.
 */

import fs from 'fs';
import { Command, Option, InvalidArgumentError } from 'commander';
import chalk from 'chalk';
import { ConfigManager } from './config/config-manager';
import { run, type SourceInput } from './runner';
import { runRepl } from './repl/shell';
import { promptPassword } from './util/prompt';
import { lookupDmpass } from './util/dmpass';
import { parseVarAssignment } from './core/vars';
import { installOutputEncodingHook, setOutputEncoding, decodeIn } from './core/encoding';
import { renderServices } from './config/service-display';
import { generateCompletion, type OptSpec, type ValueKind } from './shell-completion';
import { PSET_KEYS } from './repl/completer';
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
  return decodeIn(Buffer.concat(chunks));
}

const program = new Command();

/**
 * 由 commander 的 program.options 动态导出补全规格, 生成 shell 补全脚本.
 * flag 随 option 增减自动同步; 仅对个别 flag 标注可枚举的取值类型.
 */
function buildCompletion(shell: string): string {
  const fileLongs = new Set(['--file', '--output']);
  const specs: OptSpec[] = program.options.map((o) => {
    let value: ValueKind | undefined;
    if (o.required || o.optional) {
      if (o.argChoices && o.argChoices.length) value = 'choice';
      else if (o.long === '--service') value = 'service';
      else if (o.long && fileLongs.has(o.long)) value = 'file';
      else if (o.long === '--pset') value = 'pset';
      else value = 'plain';
    }
    return {
      long: o.long ?? undefined,
      short: o.short ?? undefined,
      value,
      choices: o.argChoices ?? undefined,
    };
  });
  specs.push({ long: '--help' }); // -h 被 host 占用, 帮助只有长名, 不在 options 里
  return generateCompletion(shell, specs, PSET_KEYS);
}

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
  .addOption(
    new Option('-h, --host <host>', 'database host (built-in default 127.0.0.1)').helpGroup(
      'Connection options'
    )
  )
  .addOption(
    new Option('-p, --port <port>', 'database port 1-65535 (built-in default 5236)')
      .argParser(parsePort)
      .helpGroup('Connection options')
  )
  .addOption(
    new Option('-U, --username <user>', 'user name (built-in default SYSDBA)').helpGroup(
      'Connection options'
    )
  )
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
    new Option('--service <name>', 'use a named service from config').helpGroup('Connection options')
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
    new Option(
      '-1, --single-transaction',
      'wrap all statements in one transaction (implies stop on first error)'
    )
      .default(false)
      .helpGroup('General options')
  )
  .addOption(
    new Option('-q, --quiet', 'quiet mode (suppress status notices like "N row(s) affected")')
      .default(false)
      .helpGroup('General options')
  )
  .addOption(
    new Option('--verbose', 'verbose error output (show errCode and stack trace)')
      .default(false)
      .helpGroup('General options')
  )
  .addOption(
    new Option('-l, --list', 'list schemas (DM has no separate database), then exit')
      .default(false)
      .helpGroup('General options')
  )
  .addOption(
    new Option('--list-services', 'list configured services from config, then exit')
      .default(false)
      .helpGroup('General options')
  )
  .addOption(
    new Option('--completion <shell>', 'print a shell completion script, then exit (bash)')
      .choices(['bash'])
      .helpGroup('General options')
  )
  .addOption(
    new Option('-v, --variable <name=value>', 'set a variable (like \\set), repeatable')
      .argParser(collect)
      .default([])
      .helpGroup('General options')
  )
  .addOption(
    new Option('--set <name=value>', 'alias of -v/--variable')
      .argParser(collect)
      .default([])
      .helpGroup('General options')
  )
  .addOption(
    new Option('-e, --echo-queries', 'echo queries sent to server (sets ECHO=queries)')
      .default(false)
      .helpGroup('General options')
  )
  .addOption(
    new Option('-E, --echo-hidden', 'echo SQL generated by backslash commands (sets ECHO_HIDDEN=on)')
      .default(false)
      .helpGroup('General options')
  )
  // Output format options
  .addOption(
    new Option('-A, --no-align', 'unaligned output (= -P format=unaligned)').helpGroup(
      'Output format options'
    )
  )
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
  .addOption(
    new Option('--csv', 'CSV output (= -P format=csv)')
      .default(false)
      .helpGroup('Output format options')
  )
  .addOption(
    new Option(
      '-P, --pset <assignment>',
      'set print option key=val (format|columns|null|fieldsep|tuples_only|border|linestyle|expanded|pager), repeatable; format includes force-aligned'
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
  .addHelpText(
    'after',
    `
Print options (-P key=val, repeatable; or \\pset key val in REPL):
  format       aligned | force-aligned | wrapped | unaligned | csv | tsv | json
               default aligned
               aligned auto-wraps on terminal when wider than target width; many-column tables may switch to expanded
               force-aligned keeps the original aligned table without fallback
  columns      <int>   target width for wrapped/auto-wrap (0 = terminal width / 80)
  null         <str>   text shown for NULL (default empty)
  fieldsep     <str>   field separator for unaligned (default |)
  tuples_only  on | off            rows only, no header/footer
  border       0 | 1 | 2           none / inner rules / full box
  linestyle    ascii | unicode     box-drawing style
  expanded     on | off | auto     one column per line; auto = only when too wide
  pager        on | off            pipe output through $PAGER

Control variables (set with -v/--set or \\set in REPL; affect execution):
  ON_ERROR_STOP=on    stop at first error (default off: continue; exit code still 1; -1 implies on)
  ECHO=queries|all    echo SQL sent to server (same as -e); echoed to stderr
  ECHO_HIDDEN=on      echo dictionary SQL from backslash commands (same as -E)
  HISTSIZE=500        max REPL history lines retained (default 500; 0 disables; \\set / -v / config history.size)

Environment:
  DMHOST DMPORT DMUSER DMPASSWORD DMSCHEMA   connection defaults (psql PG* analogs)
  DMDATABASE          compat fallback, mapped to schema (DM has no separate database)
  DMSQL_ENCODING      output byte encoding (default utf8; e.g. gb18030 or utf8)
  DMPASSFILE          password file path (default ~/.dmpass)
  DMSQLRC             REPL startup script path (default ~/.dmsqlrc)
  EDITOR / VISUAL     editor launched by \\e
  Resolution order: CLI flag > explicit --service > DM* env > built-in default.

Files:
  ~/.config/dmsql/config.{yaml,yml,json}    named services for --service (respects $XDG_CONFIG_HOME)
  ~/.dmpass                                 host:port:user:password lines (must be chmod 600)
  ~/.dmsqlrc                                run before the REPL prompt
  ~/.dmsql_history                          REPL command history (HISTSIZE lines, default 500)

Notes:
  Password is never read from the command line: use DMPASSWORD, ~/.dmpass, or -W to be prompted.
  With no -c/-f and non-TTY stdin, SQL is read from stdin; with no input on a TTY, a REPL starts.
  Positional [SCHEMA [USERNAME]] are overridden by --schema / -U.
`
  )
  .action(async (schemaArg, username, opts) => {
    // --completion: 打印 shell 补全脚本后退出 (不连库/不读 config, 不经编码 hook)
    if (opts.completion) {
      process.stdout.write(buildCompletion(opts.completion as string));
      process.exit(0);
    }

    // 输出字节编码: 默认 utf8; DMSQL_ENCODING 可启动预置.
    installOutputEncodingHook();
    if (process.env.DMSQL_ENCODING) {
      try {
        setOutputEncoding(process.env.DMSQL_ENCODING);
      } catch (error) {
        process.stderr.write(
          chalk.red(`error: ${error instanceof Error ? error.message : String(error)}\n`)
        );
        process.exit(1);
      }
    }

    const config = new ConfigManager();
    await config.load();

    // --list-services: 列配置里的 service (不连库/不要密码) , 然后退出 (dmsql 特有)
    if (opts.listServices) {
      const names = config.serviceNames();
      if (names.length === 0) {
        process.stdout.write('No services configured in ~/.config/dmsql/config.{yaml,yml,json}\n');
      } else {
        process.stdout.write(renderServices(config) + '\n');
      }
      process.exit(0);
    }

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

    // 预置变量: -v/--variable 与 --set 合并; -e/-E 是 ECHO/ECHO_HIDDEN 的便捷别名
    const initialVars: Record<string, string> = {};
    try {
      for (const a of [...(opts.variable as string[]), ...(opts.set as string[])]) {
        const { name, value } = parseVarAssignment(a);
        initialVars[name] = value;
      }
    } catch (error) {
      process.stderr.write(
        chalk.red(`error: ${error instanceof Error ? error.message : String(error)}\n`)
      );
      process.exit(1);
    }
    if (opts.echoQueries && initialVars.ECHO === undefined) initialVars.ECHO = 'queries';
    if (opts.echoHidden && initialVars.ECHO_HIDDEN === undefined) initialVars.ECHO_HIDDEN = 'on';

    // 收集 SQL 来源: -c, -f, 否则非 TTY 时读 stdin
    // -f/stdin 按启动编码 (DMSQL_ENCODING) 一次性解码; 脚本内运行时 \encoding 只影响其后的
    // 输出与 \i include, 改不了已读完的 -f 主文件 (对齐 psql -f 按 client_encoding 启动值).
    const sources: SourceInput[] = [];
    for (const sql of opts.command as string[]) sources.push(sql);
    for (const file of opts.file as string[]) {
      try {
        sources.push({ text: decodeIn(fs.readFileSync(file)), file });
      } catch (error) {
        process.stderr.write(
          chalk.red(`error: cannot read file ${file}: ${error instanceof Error ? error.message : String(error)}\n`)
        );
        process.exit(1);
      }
    }
    // -l/--list: 列 schema 后退出 (DM 无独立 database; 等价 \dn) ; 覆盖其它来源, 对齐 psql -l
    if (opts.list) {
      sources.length = 0;
      sources.push('\\dn');
    } else if (sources.length === 0 && !process.stdin.isTTY) {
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
      expanded: (pset.expanded ?? '').toLowerCase() === 'auto' ? false : isOn(pset.expanded),
      expandedAuto: (pset.expanded ?? '').toLowerCase() === 'auto',
      ...(pset.columns !== undefined ? { columns: Math.max(0, parseInt(pset.columns, 10) || 0) } : {}),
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
          initialVars,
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
      initialVars,
      config,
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

const FORMATS: OutputFormat[] = ['aligned', 'force-aligned', 'wrapped', 'unaligned', 'csv', 'tsv', 'json'];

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

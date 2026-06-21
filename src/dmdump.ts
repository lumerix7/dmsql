/**
 * dmdump 入口 - dmsql 的逻辑导出工具 (对齐 pg_dump) .
 *
 * 独立 bin (非 dmsql 的 flag/子命令) : 对齐 psql 世界里 dump 是独立的 pg_dump,
 * 且 dmsql 已占用 -t/-c/-F/-f, dump flag 会冲突. 连接 flag 与位置参数复用 dmsql
 * 的解析 (config-manager.resolveConnection) ; 对象选择用 dmdump 自己的 -n/-t/-N/-T.
 *
 * 产物纯 .sql, 回放即 `dmsql -f`, 无 dmrestore.
 */

import fs from 'fs';
import { Command, Option, InvalidArgumentError } from 'commander';
import chalk from 'chalk';
import { ConfigManager } from './config/config-manager';
import { Connection } from './core/connection';
import { promptPassword } from './util/prompt';
import { lookupDmpass } from './util/dmpass';
import { dump, type DumpOptions } from './dump/dumper';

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

const program = new Command();

program
  .name('dmdump')
  .description(chalk.cyan('DM (Dameng) logical dump tool (pg_dump-style)'))
  .usage('[options] [SCHEMA [USERNAME]]')
  // -h 留给 host (对齐 dmsql/psql) , help 改用 -? (对齐 pg_dump)
  .helpOption('-?, --help', 'show this help, then exit')
  .version(VERSION, '-V, --version', 'show version')
  .argument('[schema]', 'schema name (shorthand for --schema; also the default dump target)')
  .argument('[username]', 'user name (shorthand for -U)')
  // Connection options (复用 dmsql 语义)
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
    new Option('--schema <schema>', 'schema to connect to (DM has no separate database)').helpGroup(
      'Connection options'
    )
  )
  .addOption(
    new Option('--service <name>', 'use a named service from config').helpGroup(
      'Connection options'
    )
  )
  // Object selection
  .addOption(
    new Option('-n, --include-schema <pattern>', 'dump tables in matching schema(s) (repeatable, wildcards)')
      .argParser(collect)
      .default([])
      .helpGroup('Object selection')
  )
  .addOption(
    new Option('-N, --exclude-schema <pattern>', 'exclude matching schema(s) (repeatable)')
      .argParser(collect)
      .default([])
      .helpGroup('Object selection')
  )
  .addOption(
    new Option('-t, --table <pattern>', 'dump matching table(s) (repeatable, wildcards, owner.name)')
      .argParser(collect)
      .default([])
      .helpGroup('Object selection')
  )
  .addOption(
    new Option('-T, --exclude-table <pattern>', 'exclude matching table(s) (repeatable)')
      .argParser(collect)
      .default([])
      .helpGroup('Object selection')
  )
  // Output content
  .addOption(
    new Option('-a, --data-only', 'dump only the data, not the schema')
      .default(false)
      .helpGroup('Output content')
  )
  .addOption(
    new Option('-s, --schema-only', 'dump only the schema (DDL), no data')
      .default(false)
      .helpGroup('Output content')
  )
  .addOption(
    new Option('-c, --clean', 'emit DROP/TRUNCATE before recreating/loading')
      .default(false)
      .helpGroup('Output content')
  )
  .addOption(
    new Option('--if-exists', 'use IF EXISTS with --clean DROP')
      .default(false)
      .helpGroup('Output content')
  )
  // owner 限定默认关闭 (利于迁移) ; --owner 开启保留 "OWNER"."TABLE".
  // 注: 不用 commander 的 --no-owner 取反式 (其 default 固定为 true, 与本设计默认相反) .
  .addOption(
    new Option('--owner', 'keep owner-qualified names "OWNER"."TABLE" (default: dropped)')
      .default(false)
      .helpGroup('Output content')
  )
  .addOption(
    new Option('--target-schema <name>', 'emit SET SCHEMA "<name>" at script head').helpGroup(
      'Output content'
    )
  )
  // Output options
  .addOption(
    new Option('-f, --file <path>', 'output file (default stdout)').helpGroup('Output options')
  )
  .addOption(
    new Option('-F, --format <fmt>', 'output format: only "plain"/"p" supported (.sql)')
      .default('plain')
      .helpGroup('Output options')
  )
  .addOption(
    new Option('-v, --verbose', 'verbose progress to stderr').default(false).helpGroup('Output options')
  )
  .addHelpText(
    'after',
    `
Examples:
  dmdump --service prod                     dump every table in the connection schema (DDL+data) to stdout
  dmdump --service prod -t patrol_point     single table
  dmdump --service prod -t 'patrol_*'       wildcard
  dmdump --service prod -n APP              all tables in schema APP
  dmdump --service prod --schema-only       DDL only
  dmdump --service prod --data-only         data only
  dmdump --service prod -f backup.sql       write to a file
  dmsql  --service dev  -f backup.sql       replay (no dmrestore needed)

Notes:
  Output is a plain .sql script; replay with dmsql -f. The script header sets ON_ERROR_STOP on.
  DM commits DDL implicitly, so a DDL-containing replay cannot be rolled back as one transaction;
  use --data-only into existing tables to pair with dmsql -1 (atomic).
  Owner prefixes are dropped by default (eases migration); pass --owner to keep "OWNER"."TABLE".
  Identifiers are emitted with their exact dictionary case (DM stores quoted lower-case names).
  Password is never read from the command line: use DMPASSWORD, ~/.dmpass, or -W to be prompted.

Not yet implemented (planned): -j parallel, -Z compress, large-object toggles, --rows-per-insert,
  sequences/indexes/foreign-keys/views/procedures (v2+), CSV sidecar for big tables.

Environment:
  DMHOST DMPORT DMUSER DMPASSWORD DMSCHEMA   connection defaults (psql PG* analogs)
  DMPASSFILE          password file path (default ~/.dmpass)
`
  )
  .action(async (schemaArg, username, opts) => {
    const config = new ConfigManager();
    await config.load();

    // -F/--format: 仅支持 plain (.sql) ; custom/directory/tar 需 dmrestore, 本工具不产出
    const fmt = String(opts.format).toLowerCase();
    if (fmt !== 'plain' && fmt !== 'p') {
      fail(`unsupported output format "${opts.format}"; only "plain" (.sql) is supported`);
    }
    if (opts.dataOnly && opts.schemaOnly) {
      fail('--data-only and --schema-only are mutually exclusive');
    }
    // --owner 保留 "OWNER"."TAB" 前缀, 而 SET SCHEMA 只对无前缀语句生效 -- 二者同给自相矛盾, 告警.
    if (opts.owner && opts.targetSchema) {
      process.stderr.write(
        chalk.yellow(
          'dmdump: warning: --target-schema has no effect with --owner; owner-qualified ' +
            'statements ignore the SET SCHEMA header. Drop --owner to relocate the schema.\n'
        )
      );
    }

    const schema = opts.schema ?? schemaArg;

    let params;
    try {
      params = config.resolveConnection({
        host: opts.host,
        port: opts.port,
        user: opts.username ?? username,
        schema,
        service: opts.service,
      });
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    }

    // 密码 (对齐 psql / dmsql) : -W 强制提示; -w 从不提示; 否则 .dmpass → TTY 提示
    const forcePrompt = opts.password === true;
    const noPrompt = opts.password === false;
    if (forcePrompt) {
      params.password = await promptPassword(params.user);
    } else {
      if (params.password === undefined) {
        const r = lookupDmpass(params);
        if (r.warning) process.stderr.write(chalk.yellow(r.warning + '\n'));
        if (r.password !== undefined) params.password = r.password;
      }
      if (params.password === undefined && !noPrompt && process.stdin.isTTY) {
        params.password = await promptPassword(params.user);
      }
    }

    // 缺省导出 owner: 连接 schema, 无则连接 user (与 \d 缺省一致) .
    // 用 || 而非 ??: 配置里 schema 可能是空串 '' (非 undefined) , 需回退到 user.
    const defaultSchema = params.schema || params.user;

    const dumpOpts: DumpOptions = {
      schemas: opts.includeSchema as string[],
      excludeSchemas: opts.excludeSchema as string[],
      tables: opts.table as string[],
      excludeTables: opts.excludeTable as string[],
      schemaOnly: Boolean(opts.schemaOnly),
      dataOnly: Boolean(opts.dataOnly),
      clean: Boolean(opts.clean),
      ifExists: Boolean(opts.ifExists),
      // 默认 noOwner=true (利于迁移) ; --owner 显式保留 owner 限定
      noOwner: !opts.owner,
      targetSchema: opts.targetSchema,
      defaultSchema,
      verbose: Boolean(opts.verbose),
      version: VERSION,
      generatedAt: new Date().toISOString(),
    };

    // 输出流: -f 落盘, 否则 stdout
    const out: NodeJS.WritableStream = opts.file
      ? fs.createWriteStream(opts.file, { encoding: 'utf8' })
      : process.stdout;

    const conn = new Connection(params);
    let code = 1;
    try {
      await conn.open();
      code = await dump(conn, dumpOpts, out);
    } catch (error) {
      process.stderr.write(
        chalk.red(`dmdump: error: ${error instanceof Error ? error.message : String(error)}\n`)
      );
      code = 1;
    } finally {
      await conn.close();
    }

    // 退出: 用 process.exitCode + 自然返回, **不用 process.exit** (关键) .
    // 管道下 (dmdump ... | gzip / | less) process.stdout 是异步流, dump() 的 out.write()
    // 只入内存缓冲, 从不 await drain; 紧接着 process.exit() 会丢弃未刷出的尾部 -- 大表导出
    // 尾部静默截断且退出码 0. 改设 exitCode 后自然返回, 让事件循环排空 stdout 再退出.
    // conn 已关闭, 不会吊住事件循环. -f 落盘: 显式 end() 等写盘完成 (同步文件本就安全, 但统一处理) .
    if (opts.file) {
      await new Promise<void>((resolve) => (out as fs.WriteStream).end(resolve));
    }
    process.exitCode = code;
  });

function fail(message: string): never {
  process.stderr.write(chalk.red(`dmdump: error: ${message}\n`));
  process.exit(1);
}

program.parseAsync(process.argv).catch((error) => {
  process.stderr.write(
    chalk.red(`dmdump: error: ${error instanceof Error ? error.message : String(error)}\n`)
  );
  process.exit(1);
});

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
  // 内容布尔 flag 不设 .default(): 不传即 undefined, 便于 "CLI > config dump: > 内置默认" 三态合并.
  // 各配可在 config.yaml 的 dump: (全局) 或 service.dump: 设默认; --no-* 用于本次覆盖关掉.
  .addOption(
    new Option('-c, --clean', 'emit DROP/TRUNCATE before recreating/loading').helpGroup(
      'Output content'
    )
  )
  .addOption(new Option('--no-clean', 'do not DROP (override config dump.clean)').helpGroup('Output content'))
  .addOption(new Option('--if-exists', 'use IF EXISTS with --clean DROP').helpGroup('Output content'))
  .addOption(
    new Option('--no-if-exists', 'override config dump.ifExists').helpGroup('Output content')
  )
  .addOption(
    new Option(
      '--if-not-exists',
      'CREATE TABLE/SEQUENCE IF NOT EXISTS (idempotent create; ignored with --clean)'
    ).helpGroup('Output content')
  )
  .addOption(
    new Option('--no-if-not-exists', 'override config dump.ifNotExists').helpGroup('Output content')
  )
  .addOption(
    new Option(
      '--disable-fk',
      'DISABLE foreign keys before data load, ENABLE after (for circular / self-referencing FK)'
    ).helpGroup('Output content')
  )
  .addOption(
    new Option('--no-disable-fk', 'override config dump.disableFk').helpGroup('Output content')
  )
  .addOption(
    new Option('--copy', 'dump data as \\copy from stdin csv (faster/smaller replay than INSERTs)').helpGroup(
      'Output content'
    )
  )
  .addOption(new Option('--no-copy', 'override config dump.copy (use INSERTs)').helpGroup('Output content'))
  // owner 限定默认关闭 (利于迁移) ; --owner 保留 "OWNER"."TABLE", --no-owner 覆盖 config 关掉.
  .addOption(
    new Option('--owner', 'keep owner-qualified names "OWNER"."TABLE" (default: dropped)').helpGroup(
      'Output content'
    )
  )
  .addOption(
    new Option('--no-owner', 'drop owner-qualified names (override config dump.owner)').helpGroup(
      'Output content'
    )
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
  dmdump --service example                     dump every table in the connection schema (DDL+data) to stdout
  dmdump --service example -t sample_table     single table
  dmdump --service example -t 'sample_*'       wildcard
  dmdump --service example -n EXAMPLE          all tables in schema EXAMPLE
  dmdump --service example --schema-only       DDL only
  dmdump --service example --data-only         data only
  dmdump --service example -f backup.sql       write to a file
  dmsql  --service sample  -f backup.sql       replay (no dmrestore needed)

Notes:
  Output is a plain .sql script; replay with dmsql -f. To stop on the first error,
  replay with dmsql -v ON_ERROR_STOP=on -f.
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

    // dump 默认参数三态合并: CLI 显式 (?? 因不传为 undefined) > config dump: (全局+service) > 内置默认.
    // 布尔用 Boolean() 真转换 (非 as 断言): config 来自 YAML 类型不可信, 同时 false 经 ?? 保留 → --no-* 仍生效.
    const cfg = config.dumpDefaults(opts.service as string | undefined);
    const clean = Boolean(opts.clean ?? cfg.clean);
    const ifExists = Boolean(opts.ifExists ?? cfg.ifExists);
    let ifNotExists = Boolean(opts.ifNotExists ?? cfg.ifNotExists);
    const owner = Boolean(opts.owner ?? cfg.owner);
    const disableFk = Boolean(opts.disableFk ?? cfg.disableFk);
    const copy = Boolean(opts.copy ?? cfg.copy);
    const targetSchema = (opts.targetSchema ?? cfg.targetSchema) as string | undefined;

    // clean 与 if-not-exists 互斥: clean 已 DROP+CREATE, IF NOT EXISTS 无意义且语义冲突.
    if (clean && ifNotExists) {
      process.stderr.write(
        chalk.yellow('dmdump: warning: --if-not-exists ignored with --clean (clean drops then creates).\n')
      );
      ifNotExists = false;
    }
    // --owner 保留 "OWNER"."TAB" 前缀, 而 SET SCHEMA 只对无前缀语句生效 -- 二者同给自相矛盾, 告警.
    if (owner && targetSchema) {
      process.stderr.write(
        chalk.yellow(
          'dmdump: warning: target-schema has no effect with owner-qualified names; ' +
            'drop owner (--no-owner) to relocate the schema.\n'
        )
      );
    }

    const dumpOpts: DumpOptions = {
      schemas: opts.includeSchema as string[],
      excludeSchemas: opts.excludeSchema as string[],
      tables: opts.table as string[],
      excludeTables: opts.excludeTable as string[],
      schemaOnly: Boolean(opts.schemaOnly),
      dataOnly: Boolean(opts.dataOnly),
      clean,
      ifExists,
      ifNotExists,
      disableFk,
      copy,
      // 默认 noOwner=true (利于迁移) ; owner=true 保留 owner 限定
      noOwner: !owner,
      targetSchema,
      defaultSchema,
      verbose: Boolean(opts.verbose),
      version: VERSION,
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

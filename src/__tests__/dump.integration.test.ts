/**
 * dmdump 真库 round-trip 集成测试 (回归安全锁).
 *
 * 默认 `npm test` **跳过** (无 DB) ; 设 `DMSQL_IT_SERVICE=<dba-service>` 才运行
 * (需一个有建/删 USER 权限的 service, 如 SYSDBA) :
 *
 *   DMSQL_IT_SERVICE=SYSDBA npm run test:it
 *
 * 流程: 建源 schema (序列 + 父子表 FK + 类型表) → 真 dump() → 真 run() 回放到别
 * schema (= dmsql -f) → 比对 序列/FK/行数/值无损/拓扑序. 用后清理两个 schema.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Writable } from 'stream';
import { ConfigManager } from '../config/config-manager';
import { Connection } from '../core/connection';
import { runStatement } from '../core/query-engine';
import { lookupDmpass } from '../util/dmpass';
import { dump, type DumpOptions } from '../dump/dumper';
import { run } from '../runner';
import type { ConnectionParams, RenderOptions } from '../core/types';

const SERVICE = process.env.DMSQL_IT_SERVICE;
const d = SERVICE ? describe : describe.skip; // 无 service → 整块跳过 (保持 npm test 纯单元)

const SRC = 'DMDUMP_IT_SRC';
const DST = 'DMDUMP_IT_DST';
// Keep this compliant with stricter DM password policies used by local rehearsal images.
const PWD = 'Dmdump_It_2026!';

const render: RenderOptions = {
  format: 'aligned',
  tuplesOnly: false,
  fieldSeparator: '|',
  nullStr: '',
  color: false,
  border: 1,
  lineStyle: 'ascii',
  expanded: false,
};

/** 收集 dump() 输出为字符串的 Writable */
function collect(): { stream: Writable; text: () => string } {
  let buf = '';
  const stream = new Writable({
    write(chunk, _enc, cb) {
      buf += chunk.toString();
      cb();
    },
  });
  return { stream, text: () => buf };
}

d('dmdump round-trip (integration; set DMSQL_IT_SERVICE=<dba-service>)', () => {
  let params: ConnectionParams;
  let conn: Connection;
  let dumpOpts: DumpOptions;

  const exec = (sql: string): Promise<unknown> => runStatement(conn, sql);
  const tryExec = (sql: string): Promise<unknown> => exec(sql).catch(() => undefined);
  async function scalar(sql: string): Promise<unknown> {
    const r = await runStatement(conn, sql);
    if (r.kind !== 'query') return undefined;
    for await (const row of r.rows) return Object.values(row)[0];
    return undefined;
  }
  async function firstColumn(sql: string): Promise<string[]> {
    const r = await runStatement(conn, sql);
    if (r.kind !== 'query') return [];
    const values: string[] = [];
    for await (const row of r.rows) values.push(String(Object.values(row)[0]));
    return values;
  }

  beforeAll(async () => {
    const config = new ConfigManager();
    await config.load();
    params = config.resolveConnection({ service: SERVICE });
    if (params.password === undefined) {
      const r = lookupDmpass(params);
      if (r.password !== undefined) params.password = r.password;
    }
    conn = new Connection(params);
    await conn.open();

    // 清理上次残留, 再建源/目标 schema
    await tryExec(`DROP USER ${SRC} CASCADE`);
    await tryExec(`DROP USER ${DST} CASCADE`);
    await exec(`CREATE USER ${SRC} IDENTIFIED BY "${PWD}"`);
    await exec(`CREATE USER ${DST} IDENTIFIED BY "${PWD}"`);

    // 序列 + 父子表 (子表 DUMP_C 字母序在父表 DUMP_P 前, 用以验证拓扑排序) + 类型表
    await exec(`CREATE SEQUENCE ${SRC}.SEQ_ID START WITH 7 INCREMENT BY 3`);
    await exec(`CREATE TABLE ${SRC}.DUMP_P (id INT PRIMARY KEY, name VARCHAR(50))`);
    await exec(
      `CREATE TABLE ${SRC}.DUMP_C (id INT PRIMARY KEY, pid INT, ` +
        `CONSTRAINT FK_C_P FOREIGN KEY(pid) REFERENCES ${SRC}.DUMP_P(id))`
    );
    await exec(
      `CREATE TABLE ${SRC}.TYPES_T (` +
        `n NUMBER(18,4), s VARCHAR(100), big BIGINT, b BIT, ` +
        `uq VARCHAR(20) UNIQUE, raw BLOB, ` +
        `ts6 TIMESTAMP(6), tstz TIMESTAMP(6) WITH TIME ZONE)`
    );
    await exec(`CREATE TABLE ${SRC}.AUDIT_T (id INT)`);
    await exec(`CREATE INDEX IX_C_PID ON ${SRC}.DUMP_C(pid)`); // 用户索引, 验证 v2b 索引导出
    // v3 对象: 视图 + 函数 + 过程 + 触发器 (整 schema 导出时随出, 末尾建)
    await exec(`CREATE VIEW ${SRC}.V_PARENTS AS SELECT id, name FROM ${SRC}.DUMP_P`);
    await exec(
      `CREATE OR REPLACE FUNCTION ${SRC}.FN_DBL(x INT) RETURN INT AS BEGIN RETURN x * 2; END;`
    );
    await exec(`INSERT INTO ${SRC}.DUMP_P VALUES (1, 'parent-甲')`);
    await exec(`INSERT INTO ${SRC}.DUMP_P VALUES (2, 'parent-乙')`);
    await exec(`INSERT INTO ${SRC}.DUMP_C VALUES (10, 1)`);
    await exec(`INSERT INTO ${SRC}.DUMP_C VALUES (11, 2)`);
    await exec(
      `INSERT INTO ${SRC}.TYPES_T VALUES (` +
        `12345.6789, 'O''Brien 文,"csv"', 9007199254740993, 1, 'unique-1', ` +
        `HEXTORAW('00AAFF'), ` +
        `TO_TIMESTAMP('2026-07-19 12:34:56.123456','YYYY-MM-DD HH24:MI:SS.FF'), ` +
        `TO_TIMESTAMP_TZ('2026-07-19 12:34:56.654321 +08:00',` +
        `'YYYY-MM-DD HH24:MI:SS.FF TZH:TZM'))`
    );
    await exec(
      `CREATE OR REPLACE PROCEDURE ${SRC}.PR_AUDIT(x INT) AS ` +
        `BEGIN INSERT INTO ${SRC}.AUDIT_T VALUES (x); END;`
    );
    await exec(
      `CREATE OR REPLACE TRIGGER ${SRC}.TR_DUMP_C AFTER INSERT ON ${SRC}.DUMP_C ` +
        `FOR EACH ROW BEGIN INSERT INTO ${SRC}.AUDIT_T VALUES (:NEW.id); END;`
    );

    dumpOpts = {
      schemas: [SRC],
      excludeSchemas: [],
      tables: [],
      excludeTables: [],
      schemaOnly: false,
      dataOnly: false,
      clean: false,
      ifExists: false,
      ifNotExists: false,
      disableFk: false,
      copy: false,
      noOwner: true,
      targetSchema: DST, // 脚本头注入 SET SCHEMA "DST" → 回放落到目标 schema
      defaultSchema: SRC,
      verbose: false,
      version: 'test',
    };
  }, 60000);

  afterAll(async () => {
    if (conn) {
      await tryExec(`DROP USER ${SRC} CASCADE`);
      await tryExec(`DROP USER ${DST} CASCADE`);
      await conn.close();
    }
  });

  it('dump → 回放到别 schema: 拓扑序/序列/FK/行数/值无损', async () => {
    const { stream, text } = collect();
    const code = await dump(conn, dumpOpts, stream);
    expect(code).toBe(0);
    const sql = text();

    // 拓扑序: 序列在最前, 父表 DUMP_P 在子表 DUMP_C 之前 (字母序相反, 证明排序生效)
    expect(sql.indexOf('CREATE SEQUENCE')).toBeGreaterThanOrEqual(0);
    expect(sql.indexOf('CREATE SEQUENCE')).toBeLessThan(sql.indexOf('"DUMP_P"'));
    expect(sql.indexOf('"DUMP_P"')).toBeLessThan(sql.indexOf('"DUMP_C"'));

    // v2b 索引: 用户索引 IX_C_PID 导出, 且排在数据之后; PK/系统生成索引不出
    expect(sql).toContain('"IX_C_PID"');
    expect(sql.indexOf('INSERT INTO "DUMP_C"')).toBeLessThan(sql.indexOf('"IX_C_PID"'));
    const generatedIndexes = await firstColumn(
      `SELECT INDEX_NAME FROM ALL_INDEXES WHERE OWNER='${SRC}' AND GENERATED='Y'`
    );
    expect(generatedIndexes.length).toBeGreaterThan(0);
    for (const name of generatedIndexes) expect(sql).not.toContain(`"${name}"`);
    expect(
      Number(
        await scalar(
          `SELECT COUNT(*) FROM ALL_CONSTRAINTS ` +
            `WHERE OWNER='${SRC}' AND TABLE_NAME='TYPES_T' AND CONSTRAINT_TYPE='U'`
        )
      )
    ).toBe(1);

    // v3 对象: 四类 GET_DDL 都成功; 视图 FORCE, PL/SQL 对象独占 / 终止, 均在数据/索引之后
    expect(sql).toMatch(/CREATE OR REPLACE\s+FORCE VIEW\s+"?V_PARENTS"?/);
    expect(sql).toContain('FN_DBL');
    expect(sql).toContain('PR_AUDIT');
    expect(sql).toContain('TR_DUMP_C');
    expect(sql.indexOf('"IX_C_PID"')).toBeLessThan(sql.indexOf('V_PARENTS'));

    // 回放 (真 runner = dmsql -f) : 期望退出码 0
    const rc = await run({
      params,
      sources: [{ text: sql }],
      render,
      quiet: true,
      verbose: false,
      pager: false,
      singleTransaction: false,
    });
    expect(rc).toBe(0);

    // 结构 + 行数
    expect(Number(await scalar(`SELECT COUNT(*) FROM ${DST}.DUMP_P`))).toBe(2);
    expect(Number(await scalar(`SELECT COUNT(*) FROM ${DST}.DUMP_C`))).toBe(2);
    expect(
      Number(
        await scalar(
          `SELECT COUNT(*) FROM ALL_CONSTRAINTS WHERE OWNER='${DST}' AND CONSTRAINT_TYPE='R'`
        )
      )
    ).toBeGreaterThanOrEqual(1);
    expect(
      Number(await scalar(`SELECT COUNT(*) FROM ALL_SEQUENCES WHERE SEQUENCE_OWNER='${DST}'`))
    ).toBe(1);
    // v2b 索引回放: 用户索引 IX_C_PID 在目标重建 (GENERATED='N')
    expect(
      Number(
        await scalar(
          `SELECT COUNT(*) FROM ALL_INDEXES WHERE OWNER='${DST}' AND INDEX_NAME='IX_C_PID'`
        )
      )
    ).toBe(1);

    // v3 对象回放: 视图、函数、过程、触发器都实际可用
    expect(Number(await scalar(`SELECT COUNT(*) FROM ${DST}.V_PARENTS`))).toBe(2);
    expect(Number(await scalar(`SELECT ${DST}.FN_DBL(21) FROM DUAL`))).toBe(42);
    await exec(`CALL ${DST}.PR_AUDIT(77)`);
    await exec(`INSERT INTO ${DST}.DUMP_C VALUES (12, 1)`);
    expect(Number(await scalar(`SELECT COUNT(*) FROM ${DST}.AUDIT_T WHERE id IN (77, 12)`))).toBe(2);

    // 值无损: NUMBER 精度 / 中文 + 转义单引号 / BIGINT (>2^53)
    expect(String(await scalar(`SELECT n FROM ${DST}.TYPES_T`))).toBe('12345.6789');
    expect(String(await scalar(`SELECT s FROM ${DST}.TYPES_T`))).toBe('O\'Brien 文,"csv"');
    expect(String(await scalar(`SELECT big FROM ${DST}.TYPES_T`))).toBe('9007199254740993');
    expect(String(await scalar(`SELECT b FROM ${DST}.TYPES_T`))).toBe('1');
    expect(String(await scalar(`SELECT uq FROM ${DST}.TYPES_T`))).toBe('unique-1');
    expect(String(await scalar(`SELECT RAWTOHEX(raw) FROM ${DST}.TYPES_T`))).toBe('00AAFF');
    expect(
      String(
        await scalar(
          `SELECT TO_CHAR(ts6, 'YYYY-MM-DD HH24:MI:SS.FF6') FROM ${DST}.TYPES_T`
        )
      )
    ).toBe('2026-07-19 12:34:56.123456');
    expect(
      String(
        await scalar(
          `SELECT TO_CHAR(tstz, 'YYYY-MM-DD HH24:MI:SS.FF6 TZH:TZM') FROM ${DST}.TYPES_T`
        )
      )
    ).toBe('2026-07-19 12:34:56.654321 +08:00');
  }, 60000);

  it('--copy: 内联 CSV 单文件可真回放，时间戳/BLOB/引号值无损', async () => {
    const { stream, text } = collect();
    const code = await dump(
      conn,
      { ...dumpOpts, copy: true, clean: true, ifExists: true },
      stream
    );
    expect(code).toBe(0);
    const sql = text();
    expect(sql).toMatch(/\\copy "DUMP_P" \([^)]*\) from stdin csv null '\\N'/);
    expect(sql).toContain('\\.'); // 数据终止符
    expect(sql).not.toContain('INSERT INTO "DUMP_P"'); // 数据不再走 INSERT
    expect(sql).toContain('parent-甲'); // CSV 行含中文

    const rc = await run({
      params,
      sources: [{ text: sql }],
      render,
      quiet: true,
      verbose: false,
      pager: false,
      singleTransaction: false,
    });
    expect(rc).toBe(0);
    expect(Number(await scalar(`SELECT COUNT(*) FROM ${DST}.DUMP_C`))).toBe(2);
    expect(String(await scalar(`SELECT s FROM ${DST}.TYPES_T`))).toBe('O\'Brien 文,"csv"');
    expect(String(await scalar(`SELECT uq FROM ${DST}.TYPES_T`))).toBe('unique-1');
    expect(String(await scalar(`SELECT RAWTOHEX(raw) FROM ${DST}.TYPES_T`))).toBe('00AAFF');
    expect(
      String(
        await scalar(
          `SELECT TO_CHAR(ts6, 'YYYY-MM-DD HH24:MI:SS.FF6') FROM ${DST}.TYPES_T`
        )
      )
    ).toBe('2026-07-19 12:34:56.123456');
    expect(
      String(
        await scalar(
          `SELECT TO_CHAR(tstz, 'YYYY-MM-DD HH24:MI:SS.FF6 TZH:TZM') FROM ${DST}.TYPES_T`
        )
      )
    ).toBe('2026-07-19 12:34:56.654321 +08:00');
  }, 60000);

  it('--disable-fk: 数据前 DISABLE, 数据后 ENABLE 包裹 FK', async () => {
    const { stream, text } = collect();
    const code = await dump(conn, { ...dumpOpts, disableFk: true }, stream);
    expect(code).toBe(0);
    const sql = text();
    const disable = sql.indexOf('DISABLE CONSTRAINT');
    const enable = sql.indexOf('ENABLE CONSTRAINT');
    const firstInsert = sql.indexOf('INSERT INTO');
    expect(disable).toBeGreaterThanOrEqual(0);
    expect(enable).toBeGreaterThan(disable);
    // DISABLE 在数据前, ENABLE 在数据后
    expect(disable).toBeLessThan(firstInsert);
    expect(firstInsert).toBeLessThan(enable);
  }, 60000);
});

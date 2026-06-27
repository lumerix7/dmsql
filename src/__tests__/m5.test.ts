import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { run, extractItems, numberSourceLines } from '../runner';
import {
  VarStore,
  interpolate,
  applySetCommand,
  isSetCommand,
  applyEnvCommand,
  isEnvCommand,
  parseVarAssignment,
  varIsOn,
  echoesQueries,
  resolveHistSize,
  DEFAULT_HIST_SIZE,
} from '../core/vars';
import { parsePrompt, isPromptCommand } from '../meta/prompt';
import iconv from 'iconv-lite';
import { setOutputEncoding, resetOutputEncoding } from '../core/encoding';
import { CondStack, isConditional } from '../core/cond';
import type { ConnectionParams, RenderOptions } from '../core/types';

// --- runner 级集成测试专用: mock 掉建连与执行, 断言"不建连 / 不送 DB / 插值后的 SQL" ---
const { openMock, closeMock, runStatementMock } = vi.hoisted(() => ({
  openMock: vi.fn(),
  closeMock: vi.fn(),
  runStatementMock: vi.fn(),
}));

vi.mock('../core/connection', () => ({
  // 用 class 而非箭头函数: runner 以 `new Connection(params)` 调用
  Connection: class {
    open = openMock;
    close = closeMock;
    raw = vi.fn(() => ({ commit: vi.fn(), rollback: vi.fn() }));
  },
  buildDSN: vi.fn(() => ''),
}));

vi.mock('../core/query-engine', () => ({
  runStatement: runStatementMock,
}));

const params = (over: Partial<ConnectionParams> = {}): ConnectionParams => ({
  host: '127.0.0.1',
  port: 5236,
  user: 'SYSDBA',
  ...over,
});

describe('VarStore', () => {
  it('reseedAuto 把连接参数映射到自动变量 (PORT 为字符串) ', () => {
    const v = new VarStore(params({ schema: 'EXAMPLE' }));
    expect(v.get('USER')).toBe('SYSDBA');
    expect(v.get('HOST')).toBe('127.0.0.1');
    expect(v.get('PORT')).toBe('5236'); // 字符串
    expect(v.get('SCHEMA')).toBe('EXAMPLE');
    expect(v.get('DBNAME')).toBe('EXAMPLE'); // 兼容别名: 恒等于 SCHEMA
  });

  it('schema 缺省时 SCHEMA/DBNAME 均空串', () => {
    const v = new VarStore(params());
    expect(v.get('SCHEMA')).toBe('');
    expect(v.get('DBNAME')).toBe('');
  });

  it('set/get/has/delete', () => {
    const v = new VarStore();
    expect(v.has('example')).toBe(false);
    v.set('example', 'sample');
    expect(v.has('example')).toBe(true);
    expect(v.get('example')).toBe('sample');
    expect(v.delete('example')).toBe(true);
    expect(v.has('example')).toBe(false);
  });

  it('entries 按名排序', () => {
    const v = new VarStore();
    v.set('zeta', '1');
    v.set('alpha', '2');
    v.set('mid', '3');
    expect(v.entries().map(([k]) => k)).toEqual(['alpha', 'mid', 'zeta']);
  });

  it('reseedAuto 覆盖同名用户变量', () => {
    const v = new VarStore();
    v.set('USER', 'custom');
    v.reseedAuto(params({ user: 'SYSDBA' }));
    expect(v.get('USER')).toBe('SYSDBA');
  });
});

describe('interpolate - :name 原样形式', () => {
  it('替换已定义变量', () => {
    const v = new VarStore();
    v.set('example', 'sample');
    expect(interpolate('select :example from dual', v)).toBe('select sample from dual');
  });

  it('一条语句多个变量', () => {
    const v = new VarStore();
    v.set('a', 'A');
    v.set('b', 'B');
    expect(interpolate('select :a, :b', v)).toBe('select A, B');
  });

  it('值含分号仍为单串 (不参与切分, 由调用方在切分后插值) ', () => {
    const v = new VarStore();
    v.set('q', 'a;b');
    expect(interpolate('select :q', v)).toBe('select a;b');
  });

  it('值含换行原样插入', () => {
    const v = new VarStore();
    v.set('q', 'a\nb');
    expect(interpolate('select :q', v)).toBe('select a\nb');
  });

  it('未定义变量原样保留', () => {
    const v = new VarStore();
    expect(interpolate('select :missing from t', v)).toBe('select :missing from t');
  });

  it('冒号后跟数字不当变量 (DM 绑定占位符语义透传) ', () => {
    const v = new VarStore();
    expect(interpolate('select :1 from t', v)).toBe('select :1 from t');
  });

  it(':: 类型转换语法保留 (无同名变量时) ', () => {
    const v = new VarStore();
    expect(interpolate('select 1 ::int', v)).toBe('select 1 ::int');
  });

  it('无冒号的语句原样返回', () => {
    const v = new VarStore();
    v.set('x', 'X');
    expect(interpolate('select 1 from dual', v)).toBe('select 1 from dual');
  });
});

describe('interpolate - :\'name\' 字符串字面量形式', () => {
  it('包成 SQL 字符串', () => {
    const v = new VarStore();
    v.set('example', 'sample');
    expect(interpolate("select :'example' from dual", v)).toBe("select 'sample' from dual");
  });

  it('内嵌单引号双写转义', () => {
    const v = new VarStore();
    v.set('example', "a'b");
    expect(interpolate("select :'example'", v)).toBe("select 'a''b'");
  });

  it('未定义原样保留', () => {
    const v = new VarStore();
    expect(interpolate("select :'missing'", v)).toBe("select :'missing'");
  });
});

describe('interpolate - :"name" 标识符形式', () => {
  it('包成 SQL 标识符', () => {
    const v = new VarStore();
    v.set('t', 'my col');
    expect(interpolate('select :"t" from dual', v)).toBe('select "my col" from dual');
  });

  it('内嵌双引号双写转义', () => {
    const v = new VarStore();
    v.set('t', 'a"b');
    expect(interpolate('select :"t"', v)).toBe('select "a""b"');
  });

  it('未定义原样保留', () => {
    const v = new VarStore();
    expect(interpolate('select :"missing"', v)).toBe('select :"missing"');
  });
});

describe('interpolate - lexer-aware 上下文跳过', () => {
  it('单引号串内的 :var 不替换', () => {
    const v = new VarStore();
    v.set('x', 'X');
    expect(interpolate("select ':x' from t", v)).toBe("select ':x' from t");
  });

  it('双引号标识符内的 :var 不替换', () => {
    const v = new VarStore();
    v.set('x', 'X');
    expect(interpolate('select "col:x" from t', v)).toBe('select "col:x" from t');
  });

  it('行注释内的 :var 不替换', () => {
    const v = new VarStore();
    v.set('x', 'X');
    expect(interpolate('select 1 -- :x here\n, :x', v)).toBe('select 1 -- :x here\n, X');
  });

  it('块注释内的 :var 不替换', () => {
    const v = new VarStore();
    v.set('x', 'X');
    expect(interpolate('select /* :x */ :x', v)).toBe('select /* :x */ X');
  });

  it('plain 模式: --/引号 不抑制替换 (\\echo 等纯文本参数)', () => {
    const v = new VarStore();
    v.set('x', 'X');
    // 非 plain (SQL) : -- 后视为注释, :x 不替换
    expect(interpolate('--- end :x ---', v)).toBe('--- end :x ---');
    // plain: 全程替换, 不识别 -- / 引号 / 块注释
    expect(interpolate('--- end :x ---', v, true)).toBe('--- end X ---');
    expect(interpolate("'quoted :x'", v, true)).toBe("'quoted X'");
    expect(interpolate('a /* :x */ :x', v, true)).toBe('a /* X */ X');
  });

  it("引号内的双单引号转义后仍能正确跳出串", () => {
    const v = new VarStore();
    v.set('x', 'X');
    // 'it''s' 是一个串; 串后的 :x 应被替换
    expect(interpolate("select 'it''s', :x", v)).toBe("select 'it''s', X");
  });
});

describe('applySetCommand - \\set', () => {
  it('无参列举所有变量 (已排序) ', () => {
    const v = new VarStore();
    v.set('a', '1');
    v.set('b', '2');
    expect(applySetCommand('\\set', v).message).toBe("a = '1'\nb = '2'");
  });

  it('无变量时给出提示', () => {
    const v = new VarStore();
    expect(applySetCommand('\\set', v).message).toBe('(no variables)');
  });

  it('仅名置空串', () => {
    const v = new VarStore();
    expect(applySetCommand('\\set example', v).message).toBe("example = ''");
    expect(v.get('example')).toBe('');
  });

  it('名 + 值', () => {
    const v = new VarStore();
    expect(applySetCommand('\\set example sample', v).message).toBe("example = 'sample'");
    expect(v.get('example')).toBe('sample');
  });

  it('保留值内部空格', () => {
    const v = new VarStore();
    applySetCommand('\\set msg hello world', v);
    expect(v.get('msg')).toBe('hello world');
  });

  it('剥一层成对单引号', () => {
    const v = new VarStore();
    applySetCommand("\\set q 'select 1'", v);
    expect(v.get('q')).toBe('select 1');
  });

  it('剥一层成对双引号', () => {
    const v = new VarStore();
    applySetCommand('\\set q "select 1"', v);
    expect(v.get('q')).toBe('select 1');
  });

  it('非法变量名抛错', () => {
    const v = new VarStore();
    expect(() => applySetCommand('\\set 1bad x', v)).toThrow(/invalid variable name/);
  });

  it('命令名恰好为 set 时仍能正确解析值 (set 作为变量名) ', () => {
    const v = new VarStore();
    applySetCommand('\\set set x', v);
    expect(v.get('set')).toBe('x');
  });
});

describe('applySetCommand - \\unset', () => {
  it('删除变量', () => {
    const v = new VarStore();
    v.set('example', 'sample');
    expect(applySetCommand('\\unset example', v).message).toBe('unset: example');
    expect(v.has('example')).toBe(false);
  });

  it('缺名抛错', () => {
    const v = new VarStore();
    expect(() => applySetCommand('\\unset', v)).toThrow(/requires a variable name/);
  });
});

describe('isSetCommand', () => {
  it('识别 \\set / \\unset', () => {
    expect(isSetCommand('\\set x 1')).toBe(true);
    expect(isSetCommand('\\unset x')).toBe(true);
    expect(isSetCommand('  \\set x 1')).toBe(true);
  });

  it('不误识别 \\setfoo / 其它命令', () => {
    expect(isSetCommand('\\setfoo')).toBe(false);
    expect(isSetCommand('\\dt')).toBe(false);
    expect(isSetCommand('select 1')).toBe(false);
  });
});

describe('\\getenv / \\setenv', () => {
  it('isEnvCommand 识别, 不误判 \\set', () => {
    expect(isEnvCommand('\\getenv v X')).toBe(true);
    expect(isEnvCommand('\\setenv X v')).toBe(true);
    expect(isEnvCommand('\\set x 1')).toBe(false);
    expect(isEnvCommand('\\getenvx')).toBe(false);
  });
  it('\\setenv 设进程环境变量; \\getenv 读入 dmsql 变量', () => {
    const v = new VarStore();
    applyEnvCommand('\\setenv DMSQL_TEST_ENV hello', v);
    expect(process.env.DMSQL_TEST_ENV).toBe('hello');
    applyEnvCommand('\\getenv g DMSQL_TEST_ENV', v);
    expect(v.get('g')).toBe('hello');
    // \setenv 无值 -> 删除
    applyEnvCommand('\\setenv DMSQL_TEST_ENV', v);
    expect(process.env.DMSQL_TEST_ENV).toBeUndefined();
  });
  it('\\getenv 环境变量不存在时不改变量 (对齐 psql)', () => {
    const v = new VarStore();
    v.set('keep', 'orig');
    applyEnvCommand('\\getenv keep NO_SUCH_ENV_ABC', v);
    expect(v.get('keep')).toBe('orig');
  });
  it('\\getenv 非法变量名报错', () => {
    expect(() => applyEnvCommand('\\getenv 1bad PATH', new VarStore())).toThrow(/invalid variable name/);
  });
});

describe('\\prompt 解析', () => {
  it('isPromptCommand 识别', () => {
    expect(isPromptCommand('\\prompt x')).toBe(true);
    expect(isPromptCommand('\\promptx')).toBe(false);
  });
  it('引号提示文本 + 变量名', () => {
    expect(parsePrompt("\\prompt 'Enter city: ' c")).toEqual({ text: 'Enter city: ', name: 'c' });
  });
  it('无引号: 末 token 为变量名, 其余为提示', () => {
    expect(parsePrompt('\\prompt age')).toEqual({ text: undefined, name: 'age' });
    expect(parsePrompt('\\prompt your age q')).toEqual({ text: 'your age', name: 'q' });
  });
  it('缺变量名 / 未终止引号 / 非法名 报错', () => {
    expect(() => parsePrompt('\\prompt')).toThrow(/requires a variable name/);
    expect(() => parsePrompt("\\prompt 'x")).toThrow(/unterminated/);
    expect(() => parsePrompt('\\prompt 1bad')).toThrow(/invalid variable name/);
  });
});

describe('runner 级集成 (\\set / :var 端到端, mock 掉建连与执行) ', () => {
  const baseRender: RenderOptions = {
    format: 'aligned',
    tuplesOnly: false,
    fieldSeparator: '|',
    nullStr: '',
    color: false,
    border: 1,
    lineStyle: 'ascii',
    expanded: false,
  };
  const baseParams: ConnectionParams = { host: '127.0.0.1', port: 5236, user: 'SYSDBA' };

  beforeEach(() => {
    openMock.mockClear();
    closeMock.mockClear();
    runStatementMock.mockClear();
    runStatementMock.mockResolvedValue({ kind: 'exec', rowsAffected: 0 });
  });

  it('变量值含 ; 不破坏语句切分: runStatement 恰好一次, 收到引号包裹的完整值', async () => {
    const code = await run({
      params: baseParams,
      sources: ['\\set q a;b', "select :'q' from dual;"],
      render: baseRender,
      quiet: true,
      verbose: false,
      pager: false,
      singleTransaction: false,
    });
    expect(code).toBe(0);
    expect(runStatementMock).toHaveBeenCalledTimes(1);
    // runStatement(conn, sql, ...) -- 第二个参数是送达 DB 的 SQL
    expect(runStatementMock.mock.calls[0][1]).toBe("select 'a;b' from dual");
  });

  it('-f 风格多行源: \\set 之后的 SQL 能取到变量', async () => {
    await run({
      params: baseParams,
      sources: ['\\set x 1\nselect :x from dual;'],
      render: baseRender,
      quiet: true,
      verbose: false,
      pager: false,
      singleTransaction: false,
    });
    const sqls = runStatementMock.mock.calls.map((c) => c[1] as string);
    expect(sqls).toContain('select 1 from dual');
  });

  it('只有 \\set / \\unset: 不建连, 不送 DB', async () => {
    const code = await run({
      params: baseParams,
      sources: ['\\set q 1', '\\unset q'],
      render: baseRender,
      quiet: true,
      verbose: false,
      pager: false,
      singleTransaction: false,
    });
    expect(code).toBe(0);
    expect(openMock).not.toHaveBeenCalled();
    expect(runStatementMock).not.toHaveBeenCalled();
  });

  it('非交互 \\dservice: 只读配置, 不建连, 不送 DB', async () => {
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const code = await run({
        params: baseParams,
        sources: ['\\dservice local'],
        render: baseRender,
        quiet: true,
        verbose: false,
        pager: false,
        singleTransaction: false,
        config: {
          serviceNames: () => ['local'],
          resolveConnection: () => ({ host: '127.0.0.1', port: 5236, user: 'SYSDBA' }),
        },
      });
      const output = writeSpy.mock.calls.map((call) => String(call[0])).join('');
      expect(code).toBe(0);
      expect(output).toContain('local');
      expect(output).toContain('127.0.0.1:5236');
      expect(openMock).not.toHaveBeenCalled();
      expect(runStatementMock).not.toHaveBeenCalled();
    } finally {
      writeSpy.mockRestore();
    }
  });

  it('initialVars (-v) 可被 :var 插值取到', async () => {
    await run({
      params: baseParams,
      sources: ["select :'name' from dual;"],
      render: baseRender,
      quiet: true,
      verbose: false,
      pager: false,
      singleTransaction: false,
      initialVars: { name: 'EXAMPLE' },
    });
    expect(runStatementMock.mock.calls[0][1]).toBe("select 'EXAMPLE' from dual");
  });

  it('默认出错继续 (对齐 psql): 第 1 条失败, 第 2 条仍执行, 退出码 1', async () => {
    runStatementMock
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce({ kind: 'exec', rowsAffected: 0 });
    const code = await run({
      params: baseParams,
      sources: ['select 1 from dual;\nselect 2 from dual;'],
      render: baseRender,
      quiet: true,
      verbose: false,
      pager: false,
      singleTransaction: false,
    });
    expect(code).toBe(1);
    expect(runStatementMock).toHaveBeenCalledTimes(2);
  });

  it('ON_ERROR_STOP=on: 第 1 条失败即停, 不执行第 2 条', async () => {
    runStatementMock.mockRejectedValueOnce(new Error('boom'));
    const code = await run({
      params: baseParams,
      sources: ['select 1 from dual;\nselect 2 from dual;'],
      render: baseRender,
      quiet: true,
      verbose: false,
      pager: false,
      singleTransaction: false,
      initialVars: { ON_ERROR_STOP: 'on' },
    });
    expect(code).toBe(1);
    expect(runStatementMock).toHaveBeenCalledTimes(1);
  });

  it('-1 单事务: 即使 ON_ERROR_STOP 未置, 首错也停 (随后回滚)', async () => {
    runStatementMock.mockRejectedValueOnce(new Error('boom'));
    const code = await run({
      params: baseParams,
      sources: ['select 1 from dual;\nselect 2 from dual;'],
      render: baseRender,
      quiet: true,
      verbose: false,
      pager: false,
      singleTransaction: true,
    });
    expect(code).toBe(1);
    expect(runStatementMock).toHaveBeenCalledTimes(1);
  });

  it('-1 下 \\d 解析与各区块均以 autoCommit=false 执行 (不提交挂起事务)', async () => {
    // 解析器 (ALL_OBJECTS) 返回一张表, 触发后续 5 个区块查询; 都应 autoCommit=false
    runStatementMock.mockImplementation(async (_conn: unknown, sql: string) => {
      if (String(sql).includes('ALL_OBJECTS')) {
        return {
          kind: 'query',
          columns: [],
          rows: (async function* () {
            yield { OWNER: 'SYSDBA', OBJECT_NAME: 'T', OBJECT_TYPE: 'TABLE' };
          })(),
        };
      }
      return { kind: 'query', columns: [], rows: (async function* () {})() };
    });
    const code = await run({
      params: baseParams,
      sources: ['\\d t'],
      render: baseRender,
      quiet: true,
      verbose: false,
      pager: false,
      singleTransaction: true,
    });
    expect(code).toBe(0);
    expect(runStatementMock).toHaveBeenCalled();
    // runStatement(conn, sql, binds, batch, autoCommit, ...) -- 第 5 个参数 (idx 4) 必须为 false
    for (const call of runStatementMock.mock.calls) {
      expect(call[4]).toBe(false);
    }
  });

  it('\\gset: 单行查询结果写入变量, 后续 SQL 可引用', async () => {
    runStatementMock
      .mockResolvedValueOnce({
        kind: 'query',
        columns: [{ name: 'X' }, { name: 'Y' }],
        rows: (async function* () {
          yield { X: '42', Y: 'abc' };
        })(),
      })
      .mockResolvedValueOnce({ kind: 'exec', rowsAffected: 0 });
    const code = await run({
      params: baseParams,
      sources: ['select 42 as X, 1 as Y from dual\n\\gset\nselect :X, :Y from dual;'],
      render: baseRender,
      quiet: true,
      verbose: false,
      pager: false,
      singleTransaction: false,
    });
    expect(code).toBe(0);
    expect(runStatementMock).toHaveBeenCalledTimes(2);
    expect(runStatementMock.mock.calls[1][1]).toBe('select 42, abc from dual');
  });

  it('\\gset prefix: 按前缀写变量', async () => {
    runStatementMock
      .mockResolvedValueOnce({
        kind: 'query',
        columns: [{ name: 'N' }],
        rows: (async function* () {
          yield { N: '7' };
        })(),
      })
      .mockResolvedValueOnce({ kind: 'exec', rowsAffected: 0 });
    await run({
      params: baseParams,
      sources: ['select 7 as N from dual\n\\gset p_\nselect :p_N from dual;'],
      render: baseRender,
      quiet: true,
      verbose: false,
      pager: false,
      singleTransaction: false,
    });
    expect(runStatementMock.mock.calls[1][1]).toBe('select 7 from dual');
  });

  it('\\gdesc: 渲染查询列元数据, 不渲染查询数据', async () => {
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      runStatementMock.mockResolvedValueOnce({
        kind: 'query',
        columns: [
          { name: 'A', dbTypeName: 'NUMBER', precision: 10, scale: 0, nullable: false },
          { name: 'B', dbTypeName: 'VARCHAR', precision: 20, nullable: true },
        ],
        rows: (async function* () {})(),
      });
      const code = await run({
        params: baseParams,
        sources: ['select 1 as A, cast(null as varchar(20)) as B from dual\n\\gdesc'],
        render: baseRender,
        quiet: true,
        verbose: false,
        pager: false,
        singleTransaction: false,
      });
      const output = writeSpy.mock.calls.map((c) => String(c[0])).join('');
      expect(code).toBe(0);
      expect(runStatementMock.mock.calls[0][1]).toContain('WHERE 1 = 0');
      expect(output).toContain('A');
      expect(output).toContain('NUMBER(10,0)');
      expect(output).toContain('B');
      expect(output).toContain('VARCHAR(20)');
    } finally {
      writeSpy.mockRestore();
    }
  });

  it('\\gdesc: 排空底层结果集 (关闭游标, 不泄漏)', async () => {
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    let closed = false;
    try {
      runStatementMock.mockResolvedValueOnce({
        kind: 'query',
        columns: [{ name: 'A', dbTypeName: 'NUMBER', precision: 5, scale: 0 }],
        // WHERE 1=0 不产数据; finally 模拟真实游标关闭, \gdesc 必须驱动迭代触发它
        rows: (async function* () {
          try {
            // 无 yield
          } finally {
            closed = true;
          }
        })(),
      });
      const code = await run({
        params: baseParams,
        sources: ['select 1 as A from dual\n\\gdesc'],
        render: baseRender,
        quiet: true,
        verbose: false,
        pager: false,
        singleTransaction: false,
      });
      expect(code).toBe(0);
      expect(closed).toBe(true);
    } finally {
      writeSpy.mockRestore();
    }
  });

  it('\\gset: 先执行 ; 结束的前置语句, 仅尾部缓冲喂给 \\gset (对齐 psql)', async () => {
    runStatementMock
      .mockResolvedValueOnce({ kind: 'exec', rowsAffected: 1 }) // insert
      .mockResolvedValueOnce({
        kind: 'query',
        columns: [{ name: 'ID' }],
        rows: (async function* () {
          yield { ID: '5' };
        })(),
      }) // select max -> \gset
      .mockResolvedValueOnce({ kind: 'exec', rowsAffected: 0 }); // select :ID
    const code = await run({
      params: baseParams,
      sources: [
        'insert into t values (1);\nselect max(id) as ID from t\n\\gset\nselect :ID from dual;',
      ],
      render: baseRender,
      quiet: true,
      verbose: false,
      pager: false,
      singleTransaction: false,
    });
    expect(code).toBe(0);
    expect(runStatementMock).toHaveBeenCalledTimes(3);
    expect(runStatementMock.mock.calls[0][1]).toBe('insert into t values (1)');
    expect(runStatementMock.mock.calls[1][1]).toBe('select max(id) as ID from t');
    expect(runStatementMock.mock.calls[2][1]).toBe('select 5 from dual');
  });

  it('\\gset: 缓冲为空 (前置语句均已以 ; 结束) 时报错', async () => {
    runStatementMock.mockResolvedValueOnce({ kind: 'exec', rowsAffected: 1 }); // insert
    const code = await run({
      params: baseParams,
      sources: ['insert into t values (1);\n\\gset'],
      render: baseRender,
      quiet: true,
      verbose: false,
      pager: false,
      singleTransaction: false,
    });
    // insert 执行成功, \gset 因空缓冲报错 -> 退出码 1 (默认出错继续, 但退出码记 1)
    expect(code).toBe(1);
    expect(runStatementMock).toHaveBeenCalledTimes(1);
    expect(runStatementMock.mock.calls[0][1]).toBe('insert into t values (1)');
  });

  it('\\ir: 相对当前脚本文件 include', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dmsql-ir-'));
    const cwd = process.cwd();
    try {
      fs.mkdirSync(path.join(tmp, 'scripts', 'sub'), { recursive: true });
      fs.mkdirSync(path.join(tmp, 'work', 'sub'), { recursive: true });
      const main = path.join(tmp, 'scripts', 'main.sql');
      const child = path.join(tmp, 'scripts', 'sub', 'child.sql');
      const shadow = path.join(tmp, 'work', 'sub', 'child.sql');
      fs.writeFileSync(main, '\\ir sub/child.sql\n');
      fs.writeFileSync(child, 'select 9 from dual;\n');
      fs.writeFileSync(shadow, 'select 22 from dual;\n');
      process.chdir(path.join(tmp, 'work'));
      const code = await run({
        params: baseParams,
        sources: [{ text: fs.readFileSync(main, 'utf8'), file: main }],
        render: baseRender,
        quiet: true,
        verbose: false,
        pager: false,
        singleTransaction: false,
      });
      expect(code).toBe(0);
      expect(runStatementMock).toHaveBeenCalledTimes(1);
      expect(runStatementMock.mock.calls[0][1]).toBe('select 9 from dual');
    } finally {
      process.chdir(cwd);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('\\i: gb18030 编码的脚本文件按当前编码解码 (非交互输入端到端)', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dmsql-enc-'));
    try {
      const main = path.join(tmp, 'main.sql');
      const child = path.join(tmp, 'child.sql');
      // child 用 gb18030 字节保存 (中文字符串字面量) ; main 全 ASCII
      fs.writeFileSync(child, iconv.encode("select '你好' as M from dual;\n", 'gb18030'));
      fs.writeFileSync(main, '\\ir child.sql\n'); // \ir: 相对 main 所在目录解析
      setOutputEncoding('gb18030');
      runStatementMock.mockResolvedValueOnce({ kind: 'exec', rowsAffected: 0 });
      const code = await run({
        params: baseParams,
        sources: [{ text: fs.readFileSync(main, 'utf8'), file: main }],
        render: baseRender,
        quiet: true,
        verbose: false,
        pager: false,
        singleTransaction: false,
      });
      expect(code).toBe(0);
      // \i child.sql 按 gb18030 解码 -> SQL 含正确的中文 (不是 utf8 误读的乱码)
      expect(runStatementMock.mock.calls[0][1]).toBe("select '你好' as M from dual");
    } finally {
      resetOutputEncoding();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('\\i 自引用: 深度上限拦截, 不无限增长 (报错而非 OOM)', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dmsql-cyc-'));
    try {
      const self = path.join(tmp, 'self.sql');
      fs.writeFileSync(self, '\\i self.sql\n');
      const code = await run({
        params: baseParams,
        sources: [{ text: fs.readFileSync(self, 'utf8'), file: self }],
        render: baseRender,
        quiet: true,
        verbose: false,
        pager: false,
        singleTransaction: false,
      });
      // 默认出错继续, 但退出码记 1; 关键是返回 (未挂死/未 OOM)
      expect(code).toBe(1);
      expect(runStatementMock).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('\\copy ... to stdout 写查询输出流', async () => {
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      runStatementMock.mockResolvedValueOnce({
        kind: 'query',
        columns: [{ name: 'A' }, { name: 'B' }],
        rows: (async function* () {
          yield { A: '1', B: 'x,y' };
        })(),
      });
      const code = await run({
        params: baseParams,
        sources: ['\\copy (select 1 as A, 2 as B from dual) to stdout csv header'],
        render: baseRender,
        quiet: true,
        verbose: false,
        pager: false,
        singleTransaction: false,
      });
      const output = writeSpy.mock.calls.map((c) => String(c[0])).join('');
      expect(code).toBe(0);
      expect(output).toContain('A,B\n');
      expect(output).toContain('1,"x,y"\n');
    } finally {
      writeSpy.mockRestore();
    }
  });

  it('\\warn 输出到 stderr, 不建连', async () => {
    const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const code = await run({
        params: baseParams,
        sources: ['\\set msg hello\n\\warn :msg'],
        render: baseRender,
        quiet: true,
        verbose: false,
        pager: false,
        singleTransaction: false,
      });
      const err = errSpy.mock.calls.map((c) => String(c[0])).join('');
      expect(code).toBe(0);
      expect(err).toContain('hello\n');
      expect(openMock).not.toHaveBeenCalled();
      expect(runStatementMock).not.toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  });
});

describe('CondStack (\\if/\\elif/\\else/\\endif)', () => {
  // 简单布尔求值: on/1/true 为真
  const ev = (e: string): boolean => /^(on|true|1|yes)$/i.test(e.trim());

  it('isConditional 识别四个命令', () => {
    for (const c of ['\\if x', '\\elif y', '\\else', '\\endif']) {
      expect(isConditional(c)).toBe(true);
    }
    expect(isConditional('\\dt')).toBe(false);
    expect(isConditional('select 1')).toBe(false);
  });

  it('if on → 执行; if off → 不执行', () => {
    const a = new CondStack();
    a.handle('\\if on', ev);
    expect(a.executing()).toBe(true);
    a.handle('\\endif', ev);
    expect(a.executing()).toBe(true);

    const b = new CondStack();
    b.handle('\\if off', ev);
    expect(b.executing()).toBe(false);
  });

  it('elif/else: 仅第一个为真的分支活动', () => {
    const s = new CondStack();
    s.handle('\\if off', ev);
    expect(s.executing()).toBe(false);
    s.handle('\\elif on', ev);
    expect(s.executing()).toBe(true);
    s.handle('\\elif on', ev); // 已取定, 后续不活动
    expect(s.executing()).toBe(false);
    s.handle('\\else', ev);
    expect(s.executing()).toBe(false);
    s.handle('\\endif', ev);
    expect(s.executing()).toBe(true);
  });

  it('else: 前面都为假时才活动', () => {
    const s = new CondStack();
    s.handle('\\if off', ev);
    s.handle('\\else', ev);
    expect(s.executing()).toBe(true);
    s.handle('\\endif', ev);
    expect(s.openDepth).toBe(0);
  });

  it('嵌套: 外层 off 时内层一律不活动 (死分支不求值)', () => {
    const s = new CondStack();
    let evalCount = 0;
    const counting = (e: string): boolean => {
      evalCount++;
      return ev(e);
    };
    s.handle('\\if off', counting);
    s.handle('\\if on', counting); // 父级死, 不应求值
    expect(s.executing()).toBe(false);
    s.handle('\\endif', counting);
    s.handle('\\endif', counting);
    expect(s.openDepth).toBe(0);
    expect(evalCount).toBe(1); // 仅外层 \if off 求值过
  });

  it('语法错误: \\elif/\\else/\\endif 缺 \\if, \\else 后再 \\elif/\\else', () => {
    expect(() => new CondStack().handle('\\elif on', ev)).toThrow(/without matching/);
    expect(() => new CondStack().handle('\\endif', ev)).toThrow(/without matching/);
    const s = new CondStack();
    s.handle('\\if on', ev);
    s.handle('\\else', ev);
    expect(() => s.handle('\\elif on', ev)).toThrow(/after \\else/);
    expect(() => s.handle('\\else', ev)).toThrow(/after \\else/);
  });
});

describe('runner \\if 集成 (mock 执行)', () => {
  const baseRender: RenderOptions = {
    format: 'aligned',
    tuplesOnly: false,
    fieldSeparator: '|',
    nullStr: '',
    color: false,
    border: 1,
    lineStyle: 'ascii',
    expanded: false,
  };
  const baseParams: ConnectionParams = { host: '127.0.0.1', port: 5236, user: 'SYSDBA' };

  beforeEach(() => {
    openMock.mockClear();
    closeMock.mockClear();
    runStatementMock.mockClear();
    runStatementMock.mockResolvedValue({ kind: 'exec', rowsAffected: 0 });
  });

  const opts = (sources: string[]) => ({
    params: baseParams,
    sources,
    render: baseRender,
    quiet: true,
    verbose: false,
    pager: false,
    singleTransaction: false,
  });

  it('\\if off: 块内 SQL 不执行', async () => {
    const code = await run(opts(['\\if off\nselect 1 from dual;\n\\endif']));
    expect(code).toBe(0);
    expect(runStatementMock).not.toHaveBeenCalled();
  });

  it('\\if on: 块内 SQL 执行', async () => {
    await run(opts(['\\if on\nselect 1 from dual;\n\\endif']));
    expect(runStatementMock).toHaveBeenCalledTimes(1);
    expect(runStatementMock.mock.calls[0][1]).toBe('select 1 from dual');
  });

  it('\\elif: 仅命中分支执行', async () => {
    await run(
      opts(['\\if off\nselect 1 from dual;\n\\elif on\nselect 2 from dual;\n\\else\nselect 3 from dual;\n\\endif'])
    );
    expect(runStatementMock).toHaveBeenCalledTimes(1);
    expect(runStatementMock.mock.calls[0][1]).toBe('select 2 from dual');
  });

  it('未闭合 \\if: 退出码 1', async () => {
    const code = await run(opts(['\\if on\nselect 1 from dual;']));
    expect(code).toBe(1);
  });
});

describe('脚本能力辅助函数', () => {
  it('parseVarAssignment: NAME=VALUE', () => {
    expect(parseVarAssignment('x=1')).toEqual({ name: 'x', value: '1' });
  });
  it('parseVarAssignment: 值里含 = 只切第一个', () => {
    expect(parseVarAssignment('a=b=c')).toEqual({ name: 'a', value: 'b=c' });
  });
  it('parseVarAssignment: 无 = 则空串 (对齐 psql \\set NAME)', () => {
    expect(parseVarAssignment('FLAG')).toEqual({ name: 'FLAG', value: '' });
  });
  it('parseVarAssignment: 非法名抛错', () => {
    expect(() => parseVarAssignment('1bad=x')).toThrow(/invalid variable name/);
  });
  it('varIsOn: on/true/1/yes 为真, 其余为假', () => {
    expect(varIsOn('on')).toBe(true);
    expect(varIsOn('TRUE')).toBe(true);
    expect(varIsOn('1')).toBe(true);
    expect(varIsOn('off')).toBe(false);
    expect(varIsOn(undefined)).toBe(false);
  });
  it('echoesQueries: queries/all 为真', () => {
    expect(echoesQueries('queries')).toBe(true);
    expect(echoesQueries('all')).toBe(true);
    expect(echoesQueries('none')).toBe(false);
    expect(echoesQueries(undefined)).toBe(false);
  });
  it('resolveHistSize: 严格十进制正整数, 其余回退默认 500', () => {
    expect(resolveHistSize('100')).toBe(100);
    expect(resolveHistSize('1')).toBe(1);
    expect(resolveHistSize('0')).toBe(0); // 0 = 不留历史 (对齐 psql)
    expect(resolveHistSize('-5')).toBe(DEFAULT_HIST_SIZE);
    expect(resolveHistSize('1e3')).toBe(DEFAULT_HIST_SIZE);
    expect(resolveHistSize('0x10')).toBe(DEFAULT_HIST_SIZE);
    expect(resolveHistSize('abc')).toBe(DEFAULT_HIST_SIZE);
    expect(resolveHistSize('')).toBe(DEFAULT_HIST_SIZE);
    expect(resolveHistSize(undefined)).toBe(DEFAULT_HIST_SIZE);
    expect(resolveHistSize('  42  ')).toBe(42); // 两端空白容忍
  });
});

describe('numberSourceLines (\\sf+ / \\sv+ 源码行号)', () => {
  it('单行: 行号 1', () => {
    expect(numberSourceLines('hello\n')).toBe('1  hello\n');
  });
  it('多行: 行号递增', () => {
    expect(numberSourceLines('a\nb\nc\n')).toBe('1  a\n2  b\n3  c\n');
  });
  it('无尾换行也可', () => {
    expect(numberSourceLines('x')).toBe('1  x\n');
  });
  it('10+ 行: 行号右对齐补齐位宽', () => {
    const text = Array.from({ length: 11 }, (_, i) => `L${i}`).join('\n') + '\n';
    const out = numberSourceLines(text).split('\n');
    expect(out[0]).toBe(' 1  L0'); // 宽度 2, 个位数前补空格
    expect(out[9]).toBe('10  L9');
  });
});

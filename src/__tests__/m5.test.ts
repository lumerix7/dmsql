import { describe, it, expect, vi, beforeEach } from 'vitest';
import { run, extractItems } from '../runner';
import {
  VarStore,
  interpolate,
  applySetCommand,
  isSetCommand,
} from '../core/vars';
import type { ConnectionParams, RenderOptions } from '../core/types';

// --- runner 级集成测试专用: mock 掉建连与执行, 断言“不建连 / 不送 DB / 插值后的 SQL” ---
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
    raw = vi.fn();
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
    const v = new VarStore(params({ schema: 'APP' }));
    expect(v.get('USER')).toBe('SYSDBA');
    expect(v.get('HOST')).toBe('127.0.0.1');
    expect(v.get('PORT')).toBe('5236'); // 字符串
    expect(v.get('SCHEMA')).toBe('APP');
    expect(v.get('DBNAME')).toBe('APP'); // 兼容别名: 恒等于 SCHEMA
  });

  it('schema 缺省时 SCHEMA/DBNAME 均空串', () => {
    const v = new VarStore(params());
    expect(v.get('SCHEMA')).toBe('');
    expect(v.get('DBNAME')).toBe('');
  });

  it('set/get/has/delete', () => {
    const v = new VarStore();
    expect(v.has('foo')).toBe(false);
    v.set('foo', 'bar');
    expect(v.has('foo')).toBe(true);
    expect(v.get('foo')).toBe('bar');
    expect(v.delete('foo')).toBe(true);
    expect(v.has('foo')).toBe(false);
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

describe('interpolate — :name 原样形式', () => {
  it('替换已定义变量', () => {
    const v = new VarStore();
    v.set('foo', 'bar');
    expect(interpolate('select :foo from dual', v)).toBe('select bar from dual');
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

describe('interpolate — :\'name\' 字符串字面量形式', () => {
  it('包成 SQL 字符串', () => {
    const v = new VarStore();
    v.set('foo', 'bar');
    expect(interpolate("select :'foo' from dual", v)).toBe("select 'bar' from dual");
  });

  it('内嵌单引号双写转义', () => {
    const v = new VarStore();
    v.set('foo', "a'b");
    expect(interpolate("select :'foo'", v)).toBe("select 'a''b'");
  });

  it('未定义原样保留', () => {
    const v = new VarStore();
    expect(interpolate("select :'missing'", v)).toBe("select :'missing'");
  });
});

describe('interpolate — :"name" 标识符形式', () => {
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

describe('interpolate — lexer-aware 上下文跳过', () => {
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

  it("引号内的双单引号转义后仍能正确跳出串", () => {
    const v = new VarStore();
    v.set('x', 'X');
    // 'it''s' 是一个串；串后的 :x 应被替换
    expect(interpolate("select 'it''s', :x", v)).toBe("select 'it''s', X");
  });
});

describe('applySetCommand — \\set', () => {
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
    expect(applySetCommand('\\set foo', v).message).toBe("foo = ''");
    expect(v.get('foo')).toBe('');
  });

  it('名 + 值', () => {
    const v = new VarStore();
    expect(applySetCommand('\\set foo bar', v).message).toBe("foo = 'bar'");
    expect(v.get('foo')).toBe('bar');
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

describe('applySetCommand — \\unset', () => {
  it('删除变量', () => {
    const v = new VarStore();
    v.set('foo', 'bar');
    expect(applySetCommand('\\unset foo', v).message).toBe('unset: foo');
    expect(v.has('foo')).toBe(false);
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
    // runStatement(conn, sql, ...) —— 第二个参数是送达 DB 的 SQL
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

  it('只有 \\set / \\unset: 不建连、不送 DB', async () => {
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
});

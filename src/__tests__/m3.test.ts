import { describe, it, expect } from 'vitest';
import { splitWithRemainder } from '../core/sql-splitter';
import { getCompletions, SQL_KEYWORDS, META_COMMANDS } from '../repl/completer';
import { applyPset, describePset } from '../repl/pset';
import { planConnect } from '../repl/connect-plan';
import { shouldReusePassword } from '../repl/password-plan';
import type { ConnectionParams, RenderOptions } from '../core/types';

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

describe('splitWithRemainder (REPL 多行) ', () => {
  it('完整语句 + 残留续行', () => {
    const r = splitWithRemainder('select 1; select 2');
    expect(r.statements).toEqual(['select 1']);
    expect(r.remainder.trim()).toBe('select 2');
  });
  it('未结束语句全部留在 remainder', () => {
    const r = splitWithRemainder('select * from t\nwhere x=1');
    expect(r.statements).toEqual([]);
    expect(r.remainder).toContain('where x=1');
  });
  it('引号内分号不切分', () => {
    const r = splitWithRemainder("select ';'");
    expect(r.statements).toEqual([]);
    expect(r.remainder.trim()).toBe("select ';'");
  });
});

describe('getCompletions', () => {
  const src = {
    keywords: SQL_KEYWORDS,
    metaCommands: META_COMMANDS,
    tables: ['EXAMPLE_TABLE', 'SAMPLE_TABLE'],
    views: ['EXAMPLE_VIEW', 'SAMPLE_VIEW'],
    functions: ['EXAMPLE_FUNCTION', 'SAMPLE_PROCEDURE'],
    schemas: ['SYSDBA', 'EXAMPLE', 'SAMPLE'],
    aliases: ['example', 'local'],
  };
  it('SQL 关键字补全', () => {
    const { matches } = getCompletions('sel', src);
    expect(matches).toContain('SELECT');
  });
  it('表名补全', () => {
    const { matches } = getCompletions('select * from example_t', src);
    expect(matches).toContain('EXAMPLE_TABLE');
  });
  it('元命令补全', () => {
    const { matches, token } = getCompletions('\\d', src);
    expect(token).toBe('\\d');
    expect(matches).toEqual(expect.arrayContaining(['\\dt', '\\dn', '\\d']));
  });
  it('\\cservice 后补全 service 别名', () => {
    const { matches } = getCompletions('\\cservice ex', src);
    expect(matches).toEqual(['example']);
  });
  it('\\dservice 后补全 service 别名', () => {
    const { matches } = getCompletions('\\dservice lo', src);
    expect(matches).toEqual(['local']);
  });
  it('\\c <tgt> 补全 schema 名 (大小写不敏感前缀)', () => {
    const r = getCompletions('\\c sy', src);
    expect(r.token).toBe('sy');
    expect(r.matches).toEqual(['SYSDBA']);
    // 第二个参数 (user) 无候选, 不补
    expect(getCompletions('\\c SYSDBA ap', src).matches).toEqual([]);
  });
  it('\\pset 补全 key', () => {
    const { matches, token } = getCompletions('\\pset for', src);
    expect(token).toBe('for');
    expect(matches).toEqual(['format']);
  });
  it('\\pset format 补全取值', () => {
    const { matches } = getCompletions('\\pset format wr', src);
    expect(matches).toEqual(['wrapped']);
  });
  it('\\pset linestyle 补全取值', () => {
    const { matches } = getCompletions('\\pset linestyle uni', src);
    expect(matches).toEqual(['unicode']);
  });
  it('\\x 补全 on|off|auto', () => {
    const { matches } = getCompletions('\\x a', src);
    expect(matches).toEqual(['auto']);
  });
  it('\\d 后补全表名', () => {
    const { matches, token } = getCompletions('\\d example_t', src);
    expect(token).toBe('example_t');
    expect(matches).toContain('EXAMPLE_TABLE');
  });
  it('\\dt 后补全表名 (非视图)', () => {
    const { matches } = getCompletions('\\dt sample_t', src);
    expect(matches).toContain('SAMPLE_TABLE');
    expect(getCompletions('\\dt example_v', src).matches).not.toContain('EXAMPLE_VIEW');
  });
  it('\\dv / \\sv / \\ev 后补全视图名 (非表名)', () => {
    expect(getCompletions('\\sv example_v', src).matches).toEqual(['EXAMPLE_VIEW']);
    expect(getCompletions('\\ev sample_v', src).matches).toEqual(['SAMPLE_VIEW']);
    expect(getCompletions('\\dv example_v', src).matches).toEqual(['EXAMPLE_VIEW']);
    expect(getCompletions('\\sv sample_t', src).matches).not.toContain('SAMPLE_TABLE');
  });
  it('\\d <name> 同时补表名与视图名 (对齐 psql)', () => {
    const { matches } = getCompletions('\\d ', src);
    expect(matches).toEqual(
      expect.arrayContaining(['EXAMPLE_TABLE', 'SAMPLE_TABLE', 'EXAMPLE_VIEW', 'SAMPLE_VIEW'])
    );
  });
  it('+/S 修饰变体也正确分流 (\\sv+ / \\sf+ / \\dv+ / \\d+ / \\dtS)', () => {
    expect(getCompletions('\\sv+ example_v', src).matches).toEqual(['EXAMPLE_VIEW']); // 视图, 不是表/空
    expect(getCompletions('\\sf+ example_f', src).matches).toEqual(['EXAMPLE_FUNCTION']); // 函数
    expect(getCompletions('\\dv+ sample_v', src).matches).toEqual(['SAMPLE_VIEW']); // 视图
    expect(getCompletions('\\d+ ', src).matches).toEqual(
      expect.arrayContaining(['EXAMPLE_TABLE', 'EXAMPLE_VIEW'])
    ); // 表+视图
    expect(getCompletions('\\dtS sample_t', src).matches).toEqual(['SAMPLE_TABLE']); // 表
  });
  it('\\sf / \\ef / \\df 后补全函数/过程名 (非表名)', () => {
    expect(getCompletions('\\sf example_f', src).matches).toEqual(['EXAMPLE_FUNCTION']);
    expect(getCompletions('\\ef sample_p', src).matches).toEqual(['SAMPLE_PROCEDURE']);
    expect(getCompletions('\\df EXAMPLE_F', src).matches).toEqual(['EXAMPLE_FUNCTION']);
    // 函数类不补表名
    expect(getCompletions('\\sf example_t', src).matches).not.toContain('EXAMPLE_TABLE');
  });
});

describe('password reuse plan', () => {
  const current: ConnectionParams = {
    host: '127.0.0.1',
    port: 5236,
    user: 'SYSDBA',
    password: '<password>',
  };

  it('同 host/port/user 且目标无密码时复用当前密码', () => {
    expect(shouldReusePassword(current, { host: '127.0.0.1', port: 5236, user: 'SYSDBA' })).toBe(true);
  });

  it('切到同用户不同 host 的 service 时不复用当前密码', () => {
    expect(shouldReusePassword(current, { host: 'db.example.com', port: 5236, user: 'SYSDBA' })).toBe(false);
  });

  it('目标 service 自带密码时不复用当前密码', () => {
    expect(
      shouldReusePassword(current, {
        host: '127.0.0.1',
        port: 5236,
        user: 'SYSDBA',
        password: '<password>',
      })
    ).toBe(false);
  });
});

describe('applyPset', () => {
  it('format 切换', () => {
    expect(applyPset(baseRender, 'format', 'csv').render.format).toBe('csv');
    expect(applyPset(baseRender, 'format', 'force-aligned').render.format).toBe('force-aligned');
  });
  it('非法 format 抛错', () => {
    expect(() => applyPset(baseRender, 'format', 'bogus')).toThrow();
  });
  it('expanded 无值时翻转', () => {
    expect(applyPset(baseRender, 'expanded', undefined).render.expanded).toBe(true);
  });
  it('border 校验', () => {
    expect(applyPset(baseRender, 'border', '2').render.border).toBe(2);
    expect(() => applyPset(baseRender, 'border', '9')).toThrow();
  });
  it('null 串', () => {
    const result = applyPset(baseRender, 'null', 'NULL');
    expect(result.render.nullStr).toBe('NULL');
    expect(result.message).toBe('Null display is "NULL".');
  });
  it('expanded auto: 置 expandedAuto, 清 expanded', () => {
    const result = applyPset({ ...baseRender, expanded: true }, 'x', 'auto');
    expect(result.render.expandedAuto).toBe(true);
    expect(result.render.expanded).toBe(false);
    expect(result.message).toBe('Expanded display is used automatically.');
  });
  it('expanded on/off 清除 auto', () => {
    const result = applyPset({ ...baseRender, expandedAuto: true }, 'x', 'on');
    expect(result.render.expanded).toBe(true);
    expect(result.render.expandedAuto).toBe(false);
    expect(result.message).toBe('Expanded display is on.');
  });
  it('columns 校验', () => {
    const result = applyPset(baseRender, 'columns', '80');
    expect(result.render.columns).toBe(80);
    expect(result.message).toBe('Target width is 80.');
    expect(() => applyPset(baseRender, 'columns', '-1')).toThrow();
  });

  it('describePset 显示当前输出参数', () => {
    const render = applyPset(baseRender, 'columns', '120').render;
    expect(describePset(render, 'columns')).toBe('Target width is 120.');
    expect(describePset(baseRender, 'columns')).toBe('Target width is unset.');
    expect(describePset(baseRender, 'format')).toBe('Output format is aligned.');
    expect(describePset(render, undefined, false)).toContain('format                   aligned');
    expect(describePset(render, undefined, false)).toContain('pager                    0');
  });
});

describe('planConnect (\\c 决策)', () => {
  const cur: ConnectionParams = { host: '127.0.0.1', port: 5236, user: 'SYSDBA', schema: 'SYSDBA' };

  it('无参 → info', () => {
    expect(planConnect('', cur)).toEqual({ mode: 'info' });
  });
  it('单参非引号 → 仅切 schema (大写)', () => {
    expect(planConnect('sys', cur)).toEqual({ mode: 'schema', schema: 'SYS' });
  });
  it('单参引号 → 保留大小写', () => {
    expect(planConnect('"MixedCase"', cur)).toEqual({ mode: 'schema', schema: 'MixedCase' });
  });
  it('- 保留当前 schema', () => {
    expect(planConnect('-', cur)).toEqual({ mode: 'schema', schema: 'SYSDBA' });
  });
  it('改用户 → reconnect, schema 沿用 (- 保留)', () => {
    expect(planConnect('- example_user', cur)).toEqual({
      mode: 'reconnect',
      params: { host: '127.0.0.1', port: 5236, user: 'example_user', schema: 'SYSDBA' },
    });
  });
  it('改 schema + 用户 + 主机 + 端口 → reconnect', () => {
    expect(planConnect('example sample_user db.example.com 1521', cur)).toEqual({
      mode: 'reconnect',
      params: { host: 'db.example.com', port: 1521, user: 'sample_user', schema: 'EXAMPLE' },
    });
  });
  it('同用户同主机 (仅 schema 变) → schema, 不重连', () => {
    expect(planConnect('example SYSDBA 127.0.0.1', cur)).toEqual({
      mode: 'schema',
      schema: 'EXAMPLE',
    });
  });
});

import { describe, it, expect } from 'vitest';
import { splitWithRemainder } from '../core/sql-splitter';
import { getCompletions, SQL_KEYWORDS, META_COMMANDS } from '../repl/completer';
import { applyPset } from '../repl/pset';
import type { RenderOptions } from '../core/types';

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
    tables: ['USERS', 'ORDERS'],
    aliases: ['prod', 'local'],
  };
  it('SQL 关键字补全', () => {
    const { matches } = getCompletions('sel', src);
    expect(matches).toContain('SELECT');
  });
  it('表名补全', () => {
    const { matches } = getCompletions('select * from us', src);
    expect(matches).toContain('USERS');
  });
  it('元命令补全', () => {
    const { matches, token } = getCompletions('\\d', src);
    expect(token).toBe('\\d');
    expect(matches).toEqual(expect.arrayContaining(['\\dt', '\\dn', '\\d']));
  });
  it('\\c 后补全连接别名', () => {
    const { matches } = getCompletions('\\c pr', src);
    expect(matches).toEqual(['prod']);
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
    const { matches, token } = getCompletions('\\d us', src);
    expect(token).toBe('us');
    expect(matches).toContain('USERS');
  });
  it('\\sv 后补全表/视图名', () => {
    const { matches } = getCompletions('\\sv ord', src);
    expect(matches).toContain('ORDERS');
  });
});

describe('applyPset', () => {
  it('format 切换', () => {
    expect(applyPset(baseRender, 'format', 'csv').render.format).toBe('csv');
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
    expect(applyPset(baseRender, 'null', 'NULL').render.nullStr).toBe('NULL');
  });
  it('expanded auto: 置 expandedAuto, 清 expanded', () => {
    const r = applyPset({ ...baseRender, expanded: true }, 'x', 'auto').render;
    expect(r.expandedAuto).toBe(true);
    expect(r.expanded).toBe(false);
  });
  it('expanded on/off 清除 auto', () => {
    const r = applyPset({ ...baseRender, expandedAuto: true }, 'x', 'on').render;
    expect(r.expanded).toBe(true);
    expect(r.expandedAuto).toBe(false);
  });
  it('columns 校验', () => {
    expect(applyPset(baseRender, 'columns', '80').render.columns).toBe(80);
    expect(() => applyPset(baseRender, 'columns', '-1')).toThrow();
  });
});

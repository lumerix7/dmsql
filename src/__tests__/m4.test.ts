import { describe, it, expect } from 'vitest';
import { extractItems } from '../runner';
import { parseCopy, parseCsv, parseTsv, isCopyCommand } from '../meta/copy';
import { matchDmpass, parseDmpassLine } from '../util/dmpass';
import type { ConnectionParams } from '../core/types';

describe('extractItems 多来源边界（多个 -c）', () => {
  it('相邻来源不被拼接，各自成独立语句', () => {
    const items = extractItems(['select 1', 'select 2']);
    expect(items).toEqual([
      { kind: 'sql', text: 'select 1' },
      { kind: 'sql', text: 'select 2' },
    ]);
  });
  it('单来源内多语句仍按 ; 拆分', () => {
    const items = extractItems(['select 1; select 2']);
    expect(items.map((i) => i.text)).toEqual(['select 1', 'select 2']);
  });
});

describe('parseCopy', () => {
  it('表 to 文件，默认 csv', () => {
    expect(parseCopy('\\copy users to out.csv')).toEqual({
      direction: 'to', source: 'users', file: 'out.csv', format: 'csv', header: false,
    });
  });
  it('(查询) to 文件 tsv header', () => {
    expect(parseCopy('\\copy (select * from t where a=1) to data.tsv tsv header')).toEqual({
      direction: 'to', source: '(select * from t where a=1)', file: 'data.tsv', format: 'tsv', header: true,
    });
  });
  it('表 from 带引号文件', () => {
    expect(parseCopy("\\copy t from 'my file.csv' csv")).toMatchObject({
      direction: 'from', source: 't', file: 'my file.csv', format: 'csv',
    });
  });
  it('未知选项报错', () => {
    expect(() => parseCopy('\\copy t to x.csv bogus')).toThrow(/unknown option/);
  });
  it('isCopyCommand 识别', () => {
    expect(isCopyCommand('  \\copy t to x')).toBe(true);
    expect(isCopyCommand('\\dt')).toBe(false);
  });
});

describe('parseCsv / parseTsv', () => {
  it('引号、逗号、转义双引号', () => {
    expect(parseCsv('a,"b,c","d""e"\n1,2,3')).toEqual([
      ['a', 'b,c', 'd"e'],
      ['1', '2', '3'],
    ]);
  });
  it('CRLF 换行', () => {
    expect(parseCsv('x,y\r\n1,2\r\n')).toEqual([['x', 'y'], ['1', '2']]);
  });
  it('tsv 制表符', () => {
    expect(parseTsv('a\tb\n1\t2')).toEqual([['a', 'b'], ['1', '2']]);
  });
});

describe('.dmpass', () => {
  const p: ConnectionParams = { host: '127.0.0.1', port: 5236, user: 'SYSDBA', database: 'test' };
  it('精确匹配返回密码', () => {
    expect(matchDmpass('127.0.0.1:5236:test:SYSDBA:secret', p)).toBe('secret');
  });
  it('通配 * 匹配', () => {
    expect(matchDmpass('*:*:*:SYSDBA:pw', p)).toBe('pw');
  });
  it('不匹配返回 undefined', () => {
    expect(matchDmpass('otherhost:5236:test:SYSDBA:pw', p)).toBeUndefined();
  });
  it('注释与空行忽略', () => {
    expect(matchDmpass('# comment\n\n*:*:*:SYSDBA:pw', p)).toBe('pw');
  });
  it('转义冒号', () => {
    expect(parseDmpassLine('a\\:b:5236:test:user:pw')).toEqual(['a:b', '5236', 'test', 'user', 'pw']);
  });
});

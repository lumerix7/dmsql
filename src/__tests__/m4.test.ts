import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { extractItems } from '../runner';
import { parseCopy, parseCsv, parseTsv, isCopyCommand } from '../meta/copy';
import { matchDmpass, parseDmpassLine } from '../util/dmpass';
import { ConfigManager } from '../config/config-manager';
import { passwordPrompt } from '../util/prompt';
import type { ConnectionParams } from '../core/types';

describe('extractItems 多来源边界 (多个 -c) ', () => {
  it('相邻来源不被拼接, 各自成独立语句', () => {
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
  it('表 to 文件, 默认 csv', () => {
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
  it('null + delimiter 选项', () => {
    expect(parseCopy("\\copy t to x.csv csv header null 'NULL' delimiter '|'")).toMatchObject({
      direction: 'to', source: 't', file: 'x.csv', format: 'csv', header: true,
      nullStr: 'NULL', delimiter: '|',
    });
  });
  it('null 缺值报错', () => {
    expect(() => parseCopy('\\copy t from x.csv null')).toThrow(/requires a value/);
  });
  it('多字符 delimiter 报错', () => {
    expect(() => parseCopy("\\copy t to x.csv delimiter '||'")).toThrow(/single character/);
  });
  it('isCopyCommand 识别', () => {
    expect(isCopyCommand('  \\copy t to x')).toBe(true);
    expect(isCopyCommand('\\dt')).toBe(false);
  });
});

describe('parseCsv / parseTsv', () => {
  it('引号, 逗号, 转义双引号', () => {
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
  it('自定义分隔符 |', () => {
    expect(parseCsv('a|b\n1|2', '|')).toEqual([['a', 'b'], ['1', '2']]);
  });
});

describe('.dmpass', () => {
  const p: ConnectionParams = { host: '127.0.0.1', port: 5236, user: 'SYSDBA' };
  it('精确匹配返回密码', () => {
    expect(matchDmpass('127.0.0.1:5236:SYSDBA:secret', p)).toBe('secret');
  });
  it('通配 * 匹配', () => {
    expect(matchDmpass('*:*:SYSDBA:pw', p)).toBe('pw');
  });
  it('不匹配返回 undefined', () => {
    expect(matchDmpass('otherhost:5236:SYSDBA:pw', p)).toBeUndefined();
  });
  it('注释与空行忽略', () => {
    expect(matchDmpass('# comment\n\n*:*:SYSDBA:pw', p)).toBe('pw');
  });
  it('转义冒号', () => {
    expect(parseDmpassLine('a\\:b:5236:test:user:pw')).toEqual(['a:b', '5236', 'test', 'user', 'pw']);
  });
});

describe('ConfigManager 全局配置加载 (无项目级查找, 仅全局) ', () => {
  let tmp: string;
  let savedXdg: string | undefined;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dmsql-cfg-'));
    savedXdg = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = tmp;
  });

  afterEach(() => {
    if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = savedXdg;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('加载 YAML 全局配置并解析 service 字段', async () => {
    fs.mkdirSync(path.join(tmp, 'dmsql'), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, 'dmsql', 'config.yaml'),
      'defaultService: local\nservices:\n  local:\n    host: db.local\n    port: 1521\n    user: ADMIN\n    schema: APP\n'
    );
    const cm = new ConfigManager();
    await cm.load();
    const p = cm.resolveConnection({});
    expect(p.host).toBe('db.local');
    expect(p.port).toBe(1521);
    expect(p.user).toBe('ADMIN');
    expect(p.schema).toBe('APP');
    expect(cm.serviceNames()).toEqual(['local']);
  });

  it('加载 JSON 全局配置', async () => {
    fs.mkdirSync(path.join(tmp, 'dmsql'), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, 'dmsql', 'config.json'),
      JSON.stringify({ defaultService: 'p', services: { p: { host: 'h', port: 1, user: 'u' } } })
    );
    const cm = new ConfigManager();
    await cm.load();
    expect(cm.resolveConnection({}).host).toBe('h');
  });

  it('defaultServiceName 返回配置的默认 service', async () => {
    fs.mkdirSync(path.join(tmp, 'dmsql'), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, 'dmsql', 'config.json'),
      JSON.stringify({ defaultService: 'local', services: { local: { host: 'h' }, prod: { host: 'p' } } })
    );
    const cm = new ConfigManager();
    await cm.load();
    expect(cm.defaultServiceName()).toBe('local');
    expect(cm.serviceNames()).toEqual(['local', 'prod']);
  });

  it('YAML 与 JSON 并存时 YAML 优先', async () => {
    fs.mkdirSync(path.join(tmp, 'dmsql'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'dmsql', 'config.json'), JSON.stringify({ defaultService: 'j' }));
    fs.writeFileSync(
      path.join(tmp, 'dmsql', 'config.yaml'),
      'defaultService: local\nservices:\n  local:\n    host: yaml-wins\n'
    );
    const cm = new ConfigManager();
    await cm.load();
    expect(cm.resolveConnection({}).host).toBe('yaml-wins');
  });

  it('无配置文件时回退默认值', async () => {
    const cm = new ConfigManager();
    await cm.load();
    const p = cm.resolveConnection({});
    expect(p.host).toBe('127.0.0.1');
    expect(p.port).toBe(5236);
  });

  it('-C 指定未定义的 service 抛错', async () => {
    const cm = new ConfigManager();
    await cm.load();
    expect(() => cm.resolveConnection({ service: 'nope' })).toThrow(/not found/);
  });

  it('history.size: 非负整数有效 (含 0), 负/小数/缺省 → undefined', async () => {
    const write = async (json: object): Promise<ConfigManager> => {
      fs.mkdirSync(path.join(tmp, 'dmsql'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'dmsql', 'config.json'), JSON.stringify(json));
      const cm = new ConfigManager();
      await cm.load();
      return cm;
    };
    expect((await write({ history: { size: 100 } })).historySize()).toBe(100);
    expect((await write({ history: { size: 0 } })).historySize()).toBe(0); // 0 = 不留历史
    expect((await write({ history: { size: -5 } })).historySize()).toBeUndefined();
    expect((await write({ history: { size: 1.5 } })).historySize()).toBeUndefined();
    expect((await write({})).historySize()).toBeUndefined();
  });
});

describe('passwordPrompt (对齐 psql) ', () => {
  it('带用户名: Password for user <user>: ', () => {
    expect(passwordPrompt('SYSDBA')).toBe('Password for user SYSDBA: ');
  });
  it('无用户名退回 Password: ', () => {
    expect(passwordPrompt()).toBe('Password: ');
  });
});

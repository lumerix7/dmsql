import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { extractItems } from '../runner';
import { assertCopyAllowedInRepl, parseCopy, parseCsv, parseTsv, isCopyCommand } from '../meta/copy';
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
  it('内联 \\copy from stdin: 吞后续行到 \\. 作数据, 后续 SQL 仍独立', () => {
    const items = extractItems(['\\copy t (a, b) from stdin csv\n1,x\n2,y\n\\.\nselect 9;']);
    const copy = items.find((i) => i.kind === 'copy-stdin');
    expect(copy).toBeDefined();
    expect((copy as { data: string }).data).toBe('1,x\n2,y'); // 不含命令行与 \.
    expect(items.some((i) => i.kind === 'sql' && i.text.includes('select 9'))).toBe(true);
  });
  it('\\copy from 文件 (非 stdin) 不进内联模式, 仍是 meta', () => {
    const items = extractItems(["\\copy t from 'a.csv' csv\nselect 1;"]);
    expect(items.some((i) => i.kind === 'copy-stdin')).toBe(false);
    expect(items.some((i) => i.kind === 'meta')).toBe(true);
  });
});

describe('parseCopy', () => {
  it('表 to 文件, 默认 csv', () => {
    expect(parseCopy('\\copy sample_table to sample.csv')).toEqual({
      direction: 'to', source: 'sample_table', file: 'sample.csv', format: 'csv', header: false,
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
  it('显式列清单 (对齐 psql \\copy t (c1,c2) from): 原样保留引号', () => {
    expect(parseCopy('\\copy "owner"."t" ("id", "name") from stdin csv')).toMatchObject({
      direction: 'from',
      source: '"owner"."t"',
      columns: ['"id"', '"name"'],
      file: 'stdin',
    });
    // 无列清单时 columns 为 undefined
    expect(parseCopy('\\copy t from stdin csv').columns).toBeUndefined();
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
  it('支持 stdin/stdout 作为客户端流端点', () => {
    expect(parseCopy('\\copy t to stdout csv header')).toMatchObject({
      direction: 'to', source: 't', file: 'stdout', format: 'csv', header: true,
    });
    expect(parseCopy('\\copy t from stdin csv')).toMatchObject({
      direction: 'from', source: 't', file: 'stdin', format: 'csv',
    });
  });
  it('REPL 中拒绝 from stdin, 避免与 readline 输入冲突', () => {
    expect(() => assertCopyAllowedInRepl(parseCopy('\\copy t from stdin csv'))).toThrow(/inline data/);
    expect(() => assertCopyAllowedInRepl(parseCopy('\\copy t to stdout csv'))).not.toThrow();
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
    expect(matchDmpass('db.example.com:5236:SYSDBA:pw', p)).toBeUndefined();
  });
  it('注释与空行忽略', () => {
    expect(matchDmpass('# comment\n\n*:*:SYSDBA:pw', p)).toBe('pw');
  });
  it('转义冒号', () => {
    expect(parseDmpassLine('a\\:b:5236:example:sample:pw')).toEqual([
      'a:b',
      '5236',
      'example',
      'sample',
      'pw',
    ]);
  });
});

describe('ConfigManager 全局配置加载 (无项目级查找, 仅全局) ', () => {
  let tmp: string;
  let savedXdg: string | undefined;
  let savedEnv: Partial<NodeJS.ProcessEnv>;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dmsql-cfg-'));
    savedXdg = process.env.XDG_CONFIG_HOME;
    savedEnv = {
      DMHOST: process.env.DMHOST,
      DMPORT: process.env.DMPORT,
      DMUSER: process.env.DMUSER,
      DMPASSWORD: process.env.DMPASSWORD,
      DMSCHEMA: process.env.DMSCHEMA,
      DMDATABASE: process.env.DMDATABASE,
    };
    process.env.XDG_CONFIG_HOME = tmp;
    delete process.env.DMHOST;
    delete process.env.DMPORT;
    delete process.env.DMUSER;
    delete process.env.DMPASSWORD;
    delete process.env.DMSCHEMA;
    delete process.env.DMDATABASE;
  });

  afterEach(() => {
    if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = savedXdg;
    for (const key of ['DMHOST', 'DMPORT', 'DMUSER', 'DMPASSWORD', 'DMSCHEMA', 'DMDATABASE'] as const) {
      const value = savedEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('普通连接不隐式使用配置 service', async () => {
    fs.mkdirSync(path.join(tmp, 'dmsql'), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, 'dmsql', 'config.yaml'),
      'services:\n  local:\n    host: db.example.com\n    port: 1521\n    user: EXAMPLE\n    schema: EXAMPLE\n'
    );
    const cm = new ConfigManager();
    await cm.load();
    const p = cm.resolveConnection({});
    expect(p.host).toBe('127.0.0.1');
    expect(p.port).toBe(5236);
    expect(p.user).toBe('SYSDBA');
    expect(p.schema).toBeUndefined();
    expect(cm.serviceNames()).toEqual(['local']);
  });

  it('显式 service 才使用配置 service 字段', async () => {
    fs.mkdirSync(path.join(tmp, 'dmsql'), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, 'dmsql', 'config.yaml'),
      'services:\n  local:\n    host: db.example.com\n    port: 1521\n    user: EXAMPLE\n    schema: EXAMPLE\n'
    );
    const cm = new ConfigManager();
    await cm.load();
    const p = cm.resolveConnection({ service: 'local' });
    expect(p.host).toBe('db.example.com');
    expect(p.port).toBe(1521);
    expect(p.user).toBe('EXAMPLE');
    expect(p.schema).toBe('EXAMPLE');
  });

  it('CLI 字段覆盖显式 service 的同名字段', async () => {
    fs.mkdirSync(path.join(tmp, 'dmsql'), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, 'dmsql', 'config.yaml'),
      'services:\n  local:\n    host: db.example.com\n    port: 1521\n    user: EXAMPLE\n    schema: EXAMPLE\n'
    );
    const cm = new ConfigManager();
    await cm.load();
    const p = cm.resolveConnection({
      service: 'local',
      host: '127.0.0.1',
      port: 5236,
      user: 'SAMPLE',
    });
    expect(p.host).toBe('127.0.0.1');
    expect(p.port).toBe(5236);
    expect(p.user).toBe('SAMPLE');
    expect(p.schema).toBe('EXAMPLE');
  });

  it('加载 JSON 全局配置', async () => {
    fs.mkdirSync(path.join(tmp, 'dmsql'), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, 'dmsql', 'config.json'),
      JSON.stringify({ services: { p: { host: 'h', port: 1, user: 'u' } } })
    );
    const cm = new ConfigManager();
    await cm.load();
    expect(cm.resolveConnection({ service: 'p' }).host).toBe('h');
  });

  it('YAML 与 JSON 并存时 YAML 优先', async () => {
    fs.mkdirSync(path.join(tmp, 'dmsql'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'dmsql', 'config.json'), JSON.stringify({ services: { j: { host: 'json' } } }));
    fs.writeFileSync(
      path.join(tmp, 'dmsql', 'config.yaml'),
      'services:\n  local:\n    host: yaml.example.com\n'
    );
    const cm = new ConfigManager();
    await cm.load();
    expect(cm.resolveConnection({ service: 'local' }).host).toBe('yaml.example.com');
  });

  it('无配置文件时回退默认值', async () => {
    const cm = new ConfigManager();
    await cm.load();
    const p = cm.resolveConnection({});
    expect(p.host).toBe('127.0.0.1');
    expect(p.port).toBe(5236);
  });

  it('--service 指定未定义的 service 抛错', async () => {
    const cm = new ConfigManager();
    await cm.load();
    expect(() => cm.resolveConnection({ service: 'sample' })).toThrow(/not found/);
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

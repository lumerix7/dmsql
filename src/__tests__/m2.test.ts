import { describe, it, expect } from 'vitest';
import { Writable } from 'stream';
import { runMeta, isMetaCommand } from '../meta/registry';
import { parsePattern } from '../meta/catalog';
import { extractItems } from '../runner';
import { renderAligned, renderExpanded } from '../render/table';
import type { ColumnMeta, ConnectionParams, RenderOptions, Row } from '../core/types';

async function capture(fn: (out: NodeJS.WritableStream) => Promise<unknown>): Promise<string> {
  let buf = '';
  const out = new Writable({
    write(chunk, _enc, cb) {
      buf += chunk.toString();
      cb();
    },
  });
  await fn(out);
  return buf;
}
async function* gen(rows: Row[]): AsyncGenerator<Row> {
  for (const r of rows) yield r;
}

const params: ConnectionParams = { host: 'h', port: 5236, user: 'SYSDBA', schema: 'APP' };
const ctx = { params };

const cols: ColumnMeta[] = [
  { name: 'ID', dbTypeName: 'INT' },
  { name: 'NAME', dbTypeName: 'VARCHAR' },
];
const baseOpts: RenderOptions = {
  format: 'aligned',
  tuplesOnly: false,
  fieldSeparator: '|',
  nullStr: '',
  color: false,
  border: 1,
  lineStyle: 'ascii',
  expanded: false,
};

describe('isMetaCommand', () => {
  it('识别行首反斜杠', () => {
    expect(isMetaCommand('\\dt')).toBe(true);
    expect(isMetaCommand('  \\d t')).toBe(true);
    expect(isMetaCommand('select 1')).toBe(false);
  });
});

describe('parsePattern', () => {
  it('无参数按默认 owner，匹配全部', () => {
    expect(parsePattern(undefined, 'app')).toEqual({ owner: 'APP', like: '%', hasName: false });
  });
  it('通配 * ? 转 % _ 并大写', () => {
    expect(parsePattern('ab*', 'app')).toMatchObject({ owner: 'APP', like: 'AB%' });
    expect(parsePattern('a?c', 'app')).toMatchObject({ owner: 'APP', like: 'A_C' });
  });
  it('schema.name 拆分', () => {
    expect(parsePattern('sys.dual', 'app')).toEqual({ owner: 'SYS', like: 'DUAL', hasName: true });
  });
});

describe('runMeta 分派', () => {
  it('\\dt 生成 ALL_TABLES 查询，按当前 schema 过滤', () => {
    const r = runMeta('\\dt', ctx);
    expect(r.type).toBe('query');
    if (r.type === 'query') {
      expect(r.sql).toContain('ALL_TABLES');
      expect(r.sql).toContain("OWNER LIKE 'APP'");
    }
  });
  it('\\d <表> 生成表结构查询', () => {
    const r = runMeta('\\d users', ctx);
    expect(r.type).toBe('query');
    if (r.type === 'query') {
      expect(r.sql).toContain('ALL_TAB_COLUMNS');
      expect(r.sql).toContain("TABLE_NAME = 'USERS'");
    }
  });
  it('\\d+ 含注释列', () => {
    const r = runMeta('\\d+ users', ctx);
    if (r.type === 'query') expect(r.sql).toContain('ALL_COL_COMMENTS');
  });
  it('\\conninfo 返回文本', () => {
    const r = runMeta('\\conninfo', ctx);
    expect(r.type).toBe('text');
  });
  it('\\q 返回 quit', () => {
    expect(runMeta('\\q', ctx).type).toBe('quit');
  });
  it('开关类命令抛错指向 REPL', () => {
    expect(() => runMeta('\\x', ctx)).toThrow(/interactive-only/);
  });
  it('未知命令抛错', () => {
    expect(() => runMeta('\\zzz', ctx)).toThrow(/unknown meta-command/);
  });
});

describe('extractItems', () => {
  it('分离 SQL 与元命令并保持顺序', () => {
    const items = extractItems(['select 1;\n\\dt\nselect 2;']);
    expect(items).toEqual([
      { kind: 'sql', text: 'select 1' },
      { kind: 'meta', text: '\\dt' },
      { kind: 'sql', text: 'select 2' },
    ]);
  });
});

describe('border 渲染', () => {
  it('border=0 无分隔线与竖线', async () => {
    const text = await capture((out) =>
      renderAligned(cols, gen([{ ID: 1, NAME: 'a' }]), { ...baseOpts, border: 0 }, out)
    );
    expect(text).not.toContain('|');
    expect(text).not.toMatch(/-{2,}\+/);
  });
  it('border=2 有外框', async () => {
    const text = await capture((out) =>
      renderAligned(cols, gen([{ ID: 1, NAME: 'a' }]), { ...baseOpts, border: 2 }, out)
    );
    const lines = text.split('\n');
    expect(lines[0]).toMatch(/^\+-+\+-+\+$/);
    expect(lines[2]).toMatch(/^\+-+\+-+\+$/);
  });
  it('linestyle=unicode border=2 用 box-drawing', async () => {
    const text = await capture((out) =>
      renderAligned(cols, gen([{ ID: 1, NAME: 'a' }]), { ...baseOpts, border: 2, lineStyle: 'unicode' }, out)
    );
    const lines = text.split('\n');
    expect(lines[0]).toMatch(/^┌─+┬─+┐$/);
    expect(lines[2]).toMatch(/^├─+┼─+┤$/);
    expect(text).toContain('│');
    expect(text.split('\n').find((l) => l.startsWith('└'))).toMatch(/^└─+┴─+┘$/);
  });
});

describe('expanded 渲染', () => {
  it('每列一行，含 RECORD 头', async () => {
    const text = await capture((out) =>
      renderExpanded(cols, gen([{ ID: 1, NAME: 'a' }]), baseOpts, out)
    );
    expect(text).toContain('[ RECORD 1 ]');
    expect(text).toMatch(/ID\s+\| 1/);
    expect(text).toMatch(/NAME\s+\| a/);
  });
});

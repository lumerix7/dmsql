import { describe, it, expect } from 'vitest';
import { Writable } from 'stream';
import { splitStatements, splitWithRemainder } from '../core/sql-splitter';
import { mapError } from '../core/error-mapper';
import { renderAligned, renderWrapped, renderAuto, renderUnaligned } from '../render/table';
import { renderCsv, renderJson } from '../render/formats';
import { cellToString } from '../render/value';
import type { ColumnMeta, RenderOptions, Row } from '../core/types';

/** 把 async 渲染输出收集为字符串 */
async function capture(
  fn: (out: NodeJS.WritableStream) => Promise<unknown>
): Promise<string> {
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

describe('cellToString (类型序列化)', () => {
  it('BigInt → 十进制串 (不进 JSON.stringify)', () => {
    expect(cellToString(9223372036854775807n)).toBe('9223372036854775807');
  });
  it('number / boolean / string', () => {
    expect(cellToString(42)).toBe('42');
    expect(cellToString(true)).toBe('true');
    expect(cellToString('hi')).toBe('hi');
  });
  it('null/undefined → null', () => {
    expect(cellToString(null)).toBeNull();
    expect(cellToString(undefined)).toBeNull();
  });
  it('Buffer → 0x 十六进制', () => {
    expect(cellToString(Buffer.from([0xab, 0x01]))).toBe('0xAB01');
  });
  it('对象含 BigInt 不抛 (BigInt 安全 JSON)', () => {
    expect(() => cellToString({ n: 10n })).not.toThrow();
    expect(cellToString({ n: 10n })).toContain('10');
  });
  it('有自定义 toString 的对象 → 用其 toString (如数值包装)', () => {
    expect(cellToString({ toString: () => '12345' })).toBe('12345');
  });
});

describe('sql-splitter', () => {
  it('按分号拆分多条语句', () => {
    expect(splitStatements('select 1; select 2;')).toEqual([
      'select 1',
      'select 2',
    ]);
  });

  it('忽略字符串内的分号', () => {
    expect(splitStatements("select ';' from dual")).toEqual([
      "select ';' from dual",
    ]);
  });

  it('忽略注释内的分号', () => {
    expect(splitStatements('select 1 -- a;b\n; select 2')).toEqual([
      'select 1 -- a;b',
      'select 2',
    ]);
  });

  it('处理转义单引号', () => {
    expect(splitStatements("select 'a''b;c'")).toEqual(["select 'a''b;c'"]);
  });
});

describe('sql-splitter PL/SQL 块 + / 终止符', () => {
  it('匿名块内部 ; 不终止, 独占行 / 终止', () => {
    expect(splitStatements('begin null; end;\n/')).toEqual(['begin null; end;']);
  });

  it('CREATE PROCEDURE 内部多个 ; 不终止, / 终止', () => {
    const sql =
      'create or replace procedure p as\nbegin\n  insert into t values (1);\n  commit;\nend;\n/';
    expect(splitStatements(sql)).toEqual([
      'create or replace procedure p as\nbegin\n  insert into t values (1);\n  commit;\nend;',
    ]);
  });

  it('块后接普通语句: / 分隔, ; 正常终止', () => {
    const sql = 'begin null; end;\n/\nselect 1 from dual;';
    expect(splitStatements(sql)).toEqual(['begin null; end;', 'select 1 from dual']);
  });

  it('独占行 / 也能终止普通 SELECT (sqlplus 习惯)', () => {
    expect(splitStatements('select 1 from dual\n/')).toEqual(['select 1 from dual']);
  });

  it('除号 / 不是终止符 (同行有内容)', () => {
    expect(splitStatements('select 10/2 from dual;')).toEqual(['select 10/2 from dual']);
  });

  it('CREATE TABLE 不是 PL/SQL 块: ; 正常终止', () => {
    expect(splitStatements('create table t (id int); select 1 from dual;')).toEqual([
      'create table t (id int)',
      'select 1 from dual',
    ]);
  });

  it('REPL: 未见 / 时整个块留在 remainder (续行累积)', () => {
    const r = splitWithRemainder('begin\n  null;');
    expect(r.statements).toEqual([]);
    expect(r.remainder).toContain('begin');
  });

  it('前导注释不影响块判定', () => {
    const sql = '-- 建过程\nbegin null; end;\n/';
    expect(splitStatements(sql)).toEqual(['-- 建过程\nbegin null; end;']);
  });
});

describe('error-mapper v$ 提示', () => {
  it('-2106 + 裸 v 触发 v$ 提示', () => {
    const e = mapError(
      { errCode: -2106, message: '无效的表或视图名[V]' },
      'select * from v'
    );
    expect(e.errCode).toBe(-2106);
    expect(e.hint).toContain('V$');
  });

  it('-2106 但 SQL 正常时不提示', () => {
    const e = mapError(
      { errCode: -2106, message: '无效的表或视图名[EXAMPLE_TABLE]' },
      'select * from example_table'
    );
    expect(e.hint).toBeUndefined();
  });

  it('gv 同样触发', () => {
    const e = mapError({ errCode: -2106, message: 'x' }, 'select * from gv');
    expect(e.hint).toContain('V$');
  });
});

describe('render aligned', () => {
  it('psql 风格表格 + 页脚', async () => {
    const text = await capture((out) =>
      renderAligned(cols, gen([{ ID: 1, NAME: 'example' }, { ID: 2, NAME: 'sample' }]), baseOpts, out)
    );
    const lines = text.split('\n');
    expect(lines[1]).toMatch(/^-+\+-+$/); // 分隔线
    expect(text).toContain('(2 rows)');
    expect(text).toContain('example');
  });

  it('NULL 用 nullStr 显示', async () => {
    const text = await capture((out) =>
      renderAligned(cols, gen([{ ID: 1, NAME: null }]), { ...baseOpts, nullStr: 'NULL' }, out)
    );
    expect(text).toContain('NULL');
  });

  it('tuplesOnly 去掉表头与页脚', async () => {
    const text = await capture((out) =>
      renderAligned(cols, gen([{ ID: 1, NAME: 'a' }]), { ...baseOpts, tuplesOnly: true }, out)
    );
    expect(text).not.toContain('rows)');
    expect(text).not.toContain('NAME');
  });

  it('border=1 分隔线 + 与表头 | 严格同列 (修首列多一个 - 的 off-by-one) ', async () => {
    const c: ColumnMeta[] = [{ name: 'Name' }, { name: 'Status' }];
    const text = await capture((out) =>
      renderAligned(
        c,
        gen([
          { Name: 'EXAMPLE_NAME', Status: 'OPEN' },
          { Name: 'SYS', Status: 'EXPIRED' },
        ]),
        baseOpts,
        out
      )
    );
    const lines = text.split('\n');
    const header = lines[0];
    const rule = lines[1];
    // 首段 = 列宽 + 1 (border=1 首列无外框, 只有内侧 1 个空格) ; w0=12 → 13 个 '-'
    expect(rule).toBe('-------------+--------');
    // '+' 必须落在表头 '|' 同一列
    expect(rule.indexOf('+')).toBe(header.indexOf('|'));
  });

  it('border=2 外框拐角仍与 | 同列 (回归保护) ', async () => {
    const text = await capture((out) =>
      renderAligned(
        cols,
        gen([{ ID: 1, NAME: 'ab' }, { ID: 22, NAME: 'cd' }]),
        { ...baseOpts, border: 2 },
        out
      )
    );
    const lines = text.split('\n');
    expect(lines[0]).toBe('+----+------+'); // 顶框
    expect(lines[1]).toBe('| ID | NAME |'); // 表头
    expect(lines[2]).toBe('+----+------+'); // 中线
  });

  it('aligned 超过目标宽度时自动改用 wrapped, 不截断内容', async () => {
    const c: ColumnMeta[] = [{ name: 'V' }];
    const text = await capture((out) =>
      renderAligned(
        c,
        gen([{ V: 'abcdefghij' }]),
        { ...baseOpts, columns: 5 },
        out
      )
    );
    expect(text).toContain('abcde+');
    expect(text).toContain('fghij');
    expect(text).not.toContain('...');
  });

  it('aligned 列数过多导致 wrapped 最小宽度也超标时自动改用 expanded', async () => {
    const c: ColumnMeta[] = Array.from({ length: 12 }, (_, i) => ({ name: `C${i + 1}` }));
    const row = Object.fromEntries(c.map((col) => [col.name, 'x']));
    const text = await capture((out) =>
      renderAligned(c, gen([row]), { ...baseOpts, columns: 30 }, out)
    );
    expect(text).toContain('[ RECORD 1 ]');
    expect(text).toContain('C12');
  });

  it('force-aligned 超过目标宽度时不 fallback', async () => {
    const c: ColumnMeta[] = [{ name: 'V' }];
    const text = await capture((out) =>
      renderAligned(
        c,
        gen([{ V: 'abcdefghij' }]),
        { ...baseOpts, format: 'force-aligned', columns: 5 },
        out
      )
    );
    expect(text).toContain('abcdefghij');
    expect(text).not.toContain('abcde+');
  });
});

describe('render wrapped', () => {
  it('放得下时输出与 aligned 完全一致', async () => {
    const data = () => gen([{ ID: 1, NAME: 'example' }, { ID: 2, NAME: 'sample' }]);
    const a = await capture((out) => renderAligned(cols, data(), baseOpts, out));
    const w = await capture((out) =>
      renderWrapped(cols, data(), { ...baseOpts, format: 'wrapped', columns: 200 }, out)
    );
    expect(w).toBe(a);
  });

  it('超宽列按目标宽度折行, 续行末尾带 + 标记', async () => {
    const c: ColumnMeta[] = [{ name: 'V' }];
    const text = await capture((out) =>
      renderWrapped(
        c,
        gen([{ V: 'abcdefghij' }]),
        { ...baseOpts, format: 'wrapped', border: 1, columns: 5 },
        out
      )
    );
    expect(text).toContain('abcde+'); // 第一段 + 续行标记
    expect(text).toContain('fghij'); // 第二段
    expect(text).toContain('(1 row)');
  });

  it('CJK 全角按 2 计宽折行', async () => {
    const c: ColumnMeta[] = [{ name: 'V' }];
    const text = await capture((out) =>
      renderWrapped(
        c,
        gen([{ V: '中文字符' }]), // 每字宽 2, 共 8
        { ...baseOpts, format: 'wrapped', border: 1, columns: 4 },
        out
      )
    );
    // 宽 4 → 每行 2 个全角字
    expect(text).toContain('中文+');
    expect(text).toContain('字符');
  });
});

describe('render auto (\\x auto)', () => {
  it('窄表 → 用 aligned (有表头行)', async () => {
    const text = await capture((out) =>
      renderAuto(cols, gen([{ ID: 1, NAME: 'a' }]), { ...baseOpts, columns: 200 }, out, 'aligned')
    );
    expect(text).toContain('ID | NAME'); // 对齐表头
    expect(text).not.toContain('[ RECORD'); // 非扩展
  });
  it('超宽表 → 转扩展显示 (RECORD)', async () => {
    const c: ColumnMeta[] = [{ name: 'V' }];
    const text = await capture((out) =>
      renderAuto(c, gen([{ V: 'x'.repeat(40) }]), { ...baseOpts, columns: 10 }, out, 'aligned')
    );
    expect(text).toContain('[ RECORD 1 ]'); // 转为扩展显示
  });
});

describe('render unaligned / csv / json', () => {
  it('unaligned 用分隔符', async () => {
    const text = await capture((out) =>
      renderUnaligned(cols, gen([{ ID: 1, NAME: 'a' }]), baseOpts, out)
    );
    expect(text).toContain('ID|NAME');
    expect(text).toContain('1|a');
  });

  it('csv 转义逗号', async () => {
    const text = await capture((out) =>
      renderCsv(cols, gen([{ ID: 1, NAME: 'a,b' }]), baseOpts, out)
    );
    expect(text).toContain('"a,b"');
  });

  it('json 保留 null', async () => {
    const text = await capture((out) =>
      renderJson(cols, gen([{ ID: 1, NAME: null }]), baseOpts, out)
    );
    expect(JSON.parse(text)).toEqual([{ ID: '1', NAME: null }]);
  });
});

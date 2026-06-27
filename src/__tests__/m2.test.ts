import { describe, it, expect } from 'vitest';
import { Writable } from 'stream';
import { runMeta, isMetaCommand } from '../meta/registry';
import { parsePattern, buildEditTemplate } from '../meta/catalog';
import { isClientCommand, runClientCommand } from '../meta/client';
import { VarStore } from '../core/vars';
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

const params: ConnectionParams = { host: 'h', port: 5236, user: 'SYSDBA', schema: 'EXAMPLE' };
const ctx = { params };
const serviceConfig = {
  serviceNames: () => ['local', 'example'],
  resolveConnection: ({ service }: { service: string }): ConnectionParams => {
    if (service === 'local') return { host: '127.0.0.1', port: 5236, user: 'SYSDBA' };
    if (service === 'example')
      return { host: 'db.example.com', port: 5236, user: 'EXAMPLE', schema: 'EXAMPLE' };
    throw new Error(`service "${service}" not found`);
  },
};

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
  it('无参数按默认 owner, 匹配全部', () => {
    expect(parsePattern(undefined, 'example')).toEqual({ owner: 'EXAMPLE', like: '%', hasName: false });
  });
  it('通配 * ? 转 % _ 并大写', () => {
    expect(parsePattern('ab*', 'example')).toMatchObject({ owner: 'EXAMPLE', like: 'AB%' });
    expect(parsePattern('a?c', 'example')).toMatchObject({ owner: 'EXAMPLE', like: 'A_C' });
  });
  it('schema.name 拆分', () => {
    expect(parsePattern('sys.dual', 'example')).toEqual({ owner: 'SYS', like: 'DUAL', hasName: true });
  });
});

describe('runMeta 分派', () => {
  it('\\dt 生成 ALL_TABLES 查询, 按当前 schema 过滤', () => {
    const r = runMeta('\\dt', ctx);
    expect(r.type).toBe('query');
    if (r.type === 'query') {
      expect(r.sql).toContain('ALL_TABLES');
      expect(r.sql).toContain("OWNER LIKE 'EXAMPLE'");
    }
  });
  it('\\d <表> 返回 describe (解析 pattern: owner/name/verbose)', () => {
    const r = runMeta('\\d sample_table', ctx);
    expect(r.type).toBe('describe');
    if (r.type === 'describe') {
      expect(r.owner).toBe('EXAMPLE');
      expect(r.name).toBe('SAMPLE_TABLE');
      expect(r.verbose).toBe(false);
    }
  });
  it('\\d 通配 *: name 转 LIKE 模式 (USER%)', () => {
    const r = runMeta('\\d sample*', ctx);
    expect(r.type).toBe('describe');
    if (r.type === 'describe') expect(r.name).toBe('SAMPLE%');
  });
  it('\\d+ 设 verbose=true', () => {
    const r = runMeta('\\d+ sample_table', ctx);
    expect(r.type).toBe('describe');
    if (r.type === 'describe') expect(r.verbose).toBe(true);
  });
  it('\\conninfo 返回文本', () => {
    const r = runMeta('\\conninfo', ctx);
    expect(r.type).toBe('text');
  });
  it('\\? 将 \\dservice 列为通用元命令, 不放在 REPL-only 下', () => {
    const r = runMeta('\\?', { ...ctx, config: serviceConfig });
    expect(r.type).toBe('text');
    if (r.type === 'text') {
      expect(r.text.indexOf('\\dservice')).toBeGreaterThan(-1);
      expect(r.text.indexOf('\\dservice')).toBeLessThan(r.text.indexOf('REPL-only:'));
    }
  });
  it('\\dservice 返回配置 service 文本, 不要求 REPL', () => {
    const r = runMeta('\\dservice example', { ...ctx, config: serviceConfig });
    expect(r.type).toBe('text');
    if (r.type === 'text') {
      expect(r.text).toContain('example');
      expect(r.text).toContain('db.example.com:5236');
      expect(r.text).toContain('EXAMPLE');
    }
  });
  it('\\q 返回 quit', () => {
    expect(runMeta('\\q', ctx).type).toBe('quit');
  });
  it('开关类命令抛错指向 REPL', () => {
    expect(() => runMeta('\\x', ctx)).toThrow(/interactive-only/);
  });
  it('REPL 缓冲类命令在非交互下抛 interactive-only', () => {
    for (const c of ['\\g', '\\gx', '\\p', '\\r', '\\w f', '\\s', '\\o', '\\watch', '\\i file.sql', '\\e', '\\ef example', '\\ev v', '\\a', '\\t', '\\f ,']) {
      expect(() => runMeta(c, ctx)).toThrow(/interactive-only/);
    }
  });
  it('未知命令抛错', () => {
    expect(() => runMeta('\\zzz', ctx)).toThrow(/unknown meta-command/);
  });

  describe('buildEditTemplate (\\ef/\\ev)', () => {
    it('view: 包成 CREATE OR REPLACE VIEW ... AS, 以 ; 终止', () => {
      const t = buildEditTemplate('view', 'sysdba', 'example_view', 'SELECT 1 A FROM DUAL');
      expect(t).toBe('CREATE OR REPLACE VIEW "SYSDBA"."EXAMPLE_VIEW" AS\nSELECT 1 A FROM DUAL;\n');
    });
    it('function: DM 源码已是完整 CREATE, 仅追加独占行 / 终止 PL/SQL 块', () => {
      const src = 'CREATE OR REPLACE FUNCTION SYSDBA.FN(x INT) RETURN INT AS BEGIN RETURN x; END;';
      expect(buildEditTemplate('function', 'sysdba', 'fn', src)).toBe(src + '\n/\n');
    });
    it('view 无源码 (不存在/无参): 给骨架 SELECT', () => {
      expect(buildEditTemplate('view', 'EXAMPLE', 'NEW_VIEW', '')).toContain('SELECT 1 AS col FROM DUAL');
    });
    it('function 无源码: 给骨架 CREATE OR REPLACE FUNCTION 模板', () => {
      const t = buildEditTemplate('function', 'example', 'NEW_FUNC', '');
      expect(t).toContain('CREATE OR REPLACE FUNCTION "EXAMPLE"."NEW_FUNC"');
      expect(t).toMatch(/\n\/\n$/);
    });
  });

  it('\\ds 生成 ALL_SEQUENCES 查询', () => {
    const r = runMeta('\\ds', ctx);
    expect(r.type).toBe('query');
    if (r.type === 'query') expect(r.sql).toContain('ALL_SEQUENCES');
  });
  it('\\db 生成 DBA_TABLESPACES 查询; \\db+ 附数据文件汇总', () => {
    const r = runMeta('\\db', ctx);
    expect(r.type).toBe('query');
    if (r.type === 'query') {
      expect(r.sql).toContain('DBA_TABLESPACES');
      expect(r.sql).not.toContain('DBA_DATA_FILES');
    }
    const rv = runMeta('\\db+', ctx);
    if (rv.type === 'query') expect(rv.sql).toContain('DBA_DATA_FILES');
  });
  it('\\dp 与 \\z 同义: DBA_TAB_PRIVS 按当前 schema 聚合', () => {
    const p = runMeta('\\dp', ctx);
    const z = runMeta('\\z', ctx);
    expect(p.type).toBe('query');
    if (p.type === 'query') {
      expect(p.sql).toContain('DBA_TAB_PRIVS');
      expect(p.sql).toContain("OWNER LIKE 'EXAMPLE'");
    }
    if (p.type === 'query' && z.type === 'query') expect(z.sql).toBe(p.sql);
  });
  it('\\dconfig 生成 V$PARAMETER 查询, 按名过滤', () => {
    const r = runMeta('\\dconfig *mem*', ctx);
    expect(r.type).toBe('query');
    if (r.type === 'query') {
      expect(r.sql).toContain('V$PARAMETER');
      expect(r.sql).toContain("LIKE '%MEM%'");
    }
  });
  it('\\dt+ 含表注释 (ALL_TAB_COMMENTS)', () => {
    const r = runMeta('\\dt+', ctx);
    if (r.type === 'query') expect(r.sql).toContain('ALL_TAB_COMMENTS');
  });
  it('\\dtS 跨所有 schema (owner LIKE %)', () => {
    const r = runMeta('\\dtS', ctx);
    if (r.type === 'query') expect(r.sql).toContain("OWNER LIKE '%'");
  });
  it('\\sv 返回 source 类型, 查 ALL_VIEWS.TEXT', () => {
    const r = runMeta('\\sv myview', ctx);
    expect(r.type).toBe('source');
    if (r.type === 'source') {
      expect(r.sql).toContain('ALL_VIEWS');
      expect(r.sql).toContain("VIEW_NAME = 'MYVIEW'");
      expect(r.verbose).toBe(false);
    }
  });
  it('\\sv+ / \\sf+ 带 verbose 标志 (源码加行号)', () => {
    const v = runMeta('\\sv+ myview', ctx);
    const f = runMeta('\\sf+ myfunc', ctx);
    expect(v.type === 'source' && v.verbose).toBe(true);
    expect(f.type === 'source' && f.verbose).toBe(true);
  });
  it('\\dm 生成 ALL_MVIEWS 查询; \\dm+ 附刷新方式', () => {
    const r = runMeta('\\dm', ctx);
    expect(r.type).toBe('query');
    if (r.type === 'query') {
      expect(r.sql).toContain('ALL_MVIEWS');
      expect(r.sql).not.toContain('Method');
    }
    const rv = runMeta('\\dm+', ctx);
    if (rv.type === 'query') expect(rv.sql).toContain('Method');
  });
  it('\\sessions 生成 V$SESSIONS 查询; \\sessions+ 附事务/时间', () => {
    const r = runMeta('\\sessions', ctx);
    expect(r.type).toBe('query');
    if (r.type === 'query') {
      expect(r.sql).toContain('V$SESSIONS');
      expect(r.sql).toContain('SUBSTR'); // 非详细: SQL 截断
      expect(r.sql).not.toContain('Last activity');
    }
    const rv = runMeta('\\sessions+', ctx);
    if (rv.type === 'query') {
      expect(rv.sql).toContain('Last activity');
      expect(rv.sql).not.toContain('SUBSTR'); // 详细: 全量 SQL
    }
  });
  it('\\locks 默认仅列争用锁 (滤 IS); \\locks+ 显示全部并附表号/线程', () => {
    const r = runMeta('\\locks', ctx);
    expect(r.type).toBe('query');
    if (r.type === 'query') {
      expect(r.sql).toContain('V$LOCK');
      expect(r.sql).toContain('V$TRX');
      expect(r.sql).toContain('DBA_OBJECTS'); // TABLE_ID 解析对象名
      expect(r.sql).toContain("LMODE <> 'IS'"); // 非详细: 滤掉读意向锁噪音
      expect(r.sql).not.toContain('Thread');
    }
    const rv = runMeta('\\locks+', ctx);
    if (rv.type === 'query') {
      expect(rv.sql).toContain('Thread');
      expect(rv.sql).not.toContain("LMODE <> 'IS'"); // 详细: 不过滤
    }
  });
  it('\\sf 返回 source 类型, 按 LINE 排序', () => {
    const r = runMeta('\\sf sys.myfunc', ctx);
    expect(r.type).toBe('source');
    if (r.type === 'source') {
      expect(r.sql).toContain('ALL_SOURCE');
      expect(r.sql).toContain("OWNER = 'SYS'");
      expect(r.sql).toContain("NAME = 'MYFUNC'");
      expect(r.sql).toContain('ORDER BY LINE');
    }
  });
  it('\\sf / \\sv 缺名抛错', () => {
    expect(() => runMeta('\\sf', ctx)).toThrow(/requires/);
    expect(() => runMeta('\\sv', ctx)).toThrow(/requires/);
  });
});

describe('客户端命令 \\! \\cd \\echo \\qecho', () => {
  it('isClientCommand 识别', () => {
    for (const c of ['\\! ls', '\\!ls', '\\cd /tmp', '\\echo hi', '\\qecho hi']) {
      expect(isClientCommand(c)).toBe(true);
    }
    expect(isClientCommand('\\dt')).toBe(false);
    expect(isClientCommand('select 1')).toBe(false);
  });
  it('\\echo 写 stdout, 返回 true', async () => {
    const qbuf = await capture(async (out) => {
      // \echo 走 process.stdout, 不进 qout; 这里只验证返回 true 与 qout 不被写
      expect(runClientCommand('\\echo hello', out)).toBe(true);
    });
    expect(qbuf).toBe(''); // echo 不写 query 输出流
  });
  it('\\qecho 写 query 输出流 (受 \\o 影响的那个)', async () => {
    const qbuf = await capture(async (out) => {
      expect(runClientCommand('\\qecho data', out)).toBe(true);
    });
    expect(qbuf).toBe('data\n');
  });
  it('非客户端命令返回 false', async () => {
    await capture(async (out) => {
      expect(runClientCommand('\\dt', out)).toBe(false);
    });
  });
  it('\\qecho -n 抑制换行', async () => {
    const qbuf = await capture(async (out) => {
      expect(runClientCommand('\\qecho -n data', out)).toBe(true);
    });
    expect(qbuf).toBe('data');
  });
  it('-n 在插值前判定: :var 展开成 "-n ..." 不被误当 flag', async () => {
    const vars = new VarStore();
    vars.set('x', '-n keep');
    const qbuf = await capture(async (out) => {
      expect(runClientCommand('\\qecho :x', out, vars)).toBe(true);
    });
    // :x 先插值前不含 -n, 故 -n 仍应输出, 且保留换行
    expect(qbuf).toBe('-n keep\n');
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
  it('每列一行, 含 RECORD 头', async () => {
    const text = await capture((out) =>
      renderExpanded(cols, gen([{ ID: 1, NAME: 'a' }]), baseOpts, out)
    );
    expect(text).toContain('[ RECORD 1 ]');
    expect(text).toMatch(/ID\s+\| 1/);
    expect(text).toMatch(/NAME\s+\| a/);
  });
});

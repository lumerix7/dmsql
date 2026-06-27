/**
 * dmdump 单测: toSqlLiteral 全类型字面量转义 + buildResolveSql 关键片段.
 */

import { describe, it, expect } from 'vitest';
import { toSqlLiteral, toCsvField } from '../dump/literal';
import { buildResolveSql, orderByDependency, type DumpOptions } from '../dump/dumper';

describe('toSqlLiteral', () => {
  it('NULL / undefined → NULL (任何列类型)', () => {
    expect(toSqlLiteral(null, 'VARCHAR')).toBe('NULL');
    expect(toSqlLiteral(undefined, 'NUMBER')).toBe('NULL');
    expect(toSqlLiteral(null, 'BLOB')).toBe('NULL');
  });

  it('字符串列: 加引号, 内部单引号翻倍', () => {
    expect(toSqlLiteral('abc', 'VARCHAR')).toBe("'abc'");
    expect(toSqlLiteral("O'Brien", 'VARCHAR2')).toBe("'O''Brien'");
    expect(toSqlLiteral('', 'CHAR')).toBe("''");
    expect(toSqlLiteral('多行\n文本', 'CLOB')).toBe("'多行\n文本'");
  });

  it('关键: 数字串在 NUMBER 列不加引号 (按列类型, 非 JS 值类型)', () => {
    // 全局 fetchAsString 让 NUMBER 也成 JS string; 必须靠列类型区分
    expect(toSqlLiteral('123', 'NUMBER')).toBe('123');
    expect(toSqlLiteral('123', 'VARCHAR')).toBe("'123'");
    expect(toSqlLiteral('3.14159', 'NUMBER')).toBe('3.14159');
    expect(toSqlLiteral('12345678901234567890', 'NUMBER')).toBe('12345678901234567890');
  });

  it('整数 / BIGINT: 原样十进制', () => {
    expect(toSqlLiteral('42', 'INT')).toBe('42');
    expect(toSqlLiteral(42, 'INTEGER')).toBe('42');
    expect(toSqlLiteral(9007199254740993n, 'BIGINT')).toBe('9007199254740993');
  });

  it('FLOAT/DOUBLE: 原样; 特殊值 NaN/Infinity → NULL (无合法裸字面量)', () => {
    expect(toSqlLiteral('1.5', 'DOUBLE')).toBe('1.5');
    expect(toSqlLiteral(NaN, 'FLOAT')).toBe('NULL');
    expect(toSqlLiteral(Infinity, 'FLOAT')).toBe('NULL');
  });

  it('BIT/BOOLEAN: 统一输出 DM 可回放的 0/1', () => {
    expect(toSqlLiteral(true, 'BOOLEAN')).toBe('1');
    expect(toSqlLiteral(false, 'BOOL')).toBe('0');
    expect(toSqlLiteral(1, 'BIT')).toBe('1');
    expect(toSqlLiteral('false', 'BOOLEAN')).toBe('0');
    expect(toSqlLiteral('not-a-boolean', 'BOOLEAN')).toBe('NULL');
  });

  it('DATE: TO_DATE 显式格式 (Date 与 string 两路)', () => {
    const d = new Date(2024, 0, 2, 3, 4, 5); // 本地时间 2024-01-02 03:04:05
    expect(toSqlLiteral(d, 'DATE')).toBe("TO_DATE('2024-01-02 03:04:05', 'YYYY-MM-DD HH24:MI:SS')");
    expect(toSqlLiteral('2024-01-02 03:04:05', 'DATE')).toBe(
      "TO_DATE('2024-01-02 03:04:05', 'YYYY-MM-DD HH24:MI:SS')"
    );
  });

  it('TIMESTAMP: TO_TIMESTAMP 带小数秒', () => {
    const d = new Date(2024, 0, 2, 3, 4, 5, 678);
    expect(toSqlLiteral(d, 'TIMESTAMP')).toBe(
      "TO_TIMESTAMP('2024-01-02 03:04:05.678', 'YYYY-MM-DD HH24:MI:SS.FF')"
    );
    expect(toSqlLiteral('2024-01-02 03:04:05.123456 +08:00', 'DATETIME WITH TIME ZONE')).toBe(
      "TO_TIMESTAMP_TZ('2024-01-02 03:04:05.123456 +08:00', 'YYYY-MM-DD HH24:MI:SS.FF TZH:TZM')"
    );
    expect(toSqlLiteral('2024-01-02 03:04:05', 'TIMESTAMP(0)')).toBe(
      "TO_TIMESTAMP('2024-01-02 03:04:05', 'YYYY-MM-DD HH24:MI:SS')"
    );
  });

  it('BLOB/二进制: HEXTORAW (Buffer → hex 大写)', () => {
    expect(toSqlLiteral(Buffer.from([0xaa, 0xbb, 0x01]), 'BLOB')).toBe("HEXTORAW('AABB01')");
    expect(toSqlLiteral(Buffer.alloc(0), 'BLOB')).toBe("HEXTORAW('')");
    // string 形式去 0x 前缀
    expect(toSqlLiteral('0xDEAD', 'VARBINARY')).toBe("HEXTORAW('DEAD')");
    expect(toSqlLiteral('beef', 'RAW')).toBe("HEXTORAW('BEEF')");
  });

  it('未知类型: 退化为字符串引号 (最安全, 不产出非法裸 token)', () => {
    expect(toSqlLiteral('x', 'SOME_UDT')).toBe("'x'");
    expect(toSqlLiteral('x', undefined)).toBe("'x'");
  });
});

describe('toCsvField (--copy 的 CSV 裸值; null = SQL NULL)', () => {
  it('NULL → null (任何列类型)', () => {
    expect(toCsvField(null, 'VARCHAR')).toBeNull();
    expect(toCsvField(undefined, 'NUMBER')).toBeNull();
  });
  it('字符串原样 (不加引号; 转义留给 csvEscape)', () => {
    expect(toCsvField("O'Brien", 'VARCHAR')).toBe("O'Brien");
    expect(toCsvField('', 'VARCHAR')).toBe(''); // 空串保留 (非 NULL)
  });
  it('数值原样; NaN/Inf/空 → null', () => {
    expect(toCsvField('123', 'NUMBER')).toBe('123');
    expect(toCsvField(9007199254740993n, 'BIGINT')).toBe('9007199254740993');
    expect(toCsvField(NaN, 'FLOAT')).toBeNull();
    expect(toCsvField('', 'NUMBER')).toBeNull();
  });
  it('BIT/BOOLEAN → 0/1', () => {
    expect(toCsvField(true, 'BOOLEAN')).toBe('1');
    expect(toCsvField(false, 'BIT')).toBe('0');
    expect(toCsvField('not-a-boolean', 'BOOL')).toBeNull();
  });
  it('日期/时间戳 → 精确文本 (无 TO_DATE 包裹)', () => {
    const d = new Date(2026, 5, 1, 12, 30, 45, 678);
    expect(toCsvField(d, 'DATE')).toBe('2026-06-01 12:30:45');
    expect(toCsvField(d, 'TIMESTAMP')).toBe('2026-06-01 12:30:45.678');
  });
  it('二进制 → hex 大写无 0x (Buffer / string 两路)', () => {
    expect(toCsvField(Buffer.from([0xaa, 0xbb]), 'BLOB')).toBe('AABB');
    expect(toCsvField('0xdead', 'RAW')).toBe('DEAD');
  });
});

function baseOpts(over: Partial<DumpOptions>): DumpOptions {
  return {
    schemas: [],
    excludeSchemas: [],
    tables: [],
    excludeTables: [],
    schemaOnly: false,
    dataOnly: false,
    clean: false,
    ifExists: false,
    ifNotExists: false,
    disableFk: false,
    copy: false,
    noOwner: true,
    defaultSchema: 'EXAMPLE',
    verbose: false,
    version: '0.0.0',
    ...over,
  };
}

describe('buildResolveSql', () => {
  it('无 -n/-t: 限定连接缺省 schema', () => {
    const sql = buildResolveSql(baseOpts({}));
    expect(sql).toContain('FROM ALL_TABLES');
    expect(sql).toContain("UPPER(OWNER) = UPPER('EXAMPLE')");
    expect(sql).toContain('ORDER BY OWNER, TABLE_NAME');
  });

  it('-t 通配: * → %, 大小写不敏感匹配', () => {
    const sql = buildResolveSql(baseOpts({ tables: ['sample_*'] }));
    expect(sql).toContain("UPPER(TABLE_NAME) LIKE UPPER('sample_%')");
  });

  it('-t owner.name: 解析出 owner 段', () => {
    const sql = buildResolveSql(baseOpts({ tables: ['EXAMPLE.t1'] }));
    expect(sql).toContain("UPPER(OWNER) LIKE UPPER('EXAMPLE')");
    expect(sql).toContain("UPPER(TABLE_NAME) LIKE UPPER('t1')");
  });

  it('-n include schema 集合', () => {
    const sql = buildResolveSql(baseOpts({ schemas: ['EXAMPLE', 'SAMPLE'] }));
    expect(sql).toContain("UPPER(OWNER) LIKE UPPER('EXAMPLE')");
    expect(sql).toContain("UPPER(OWNER) LIKE UPPER('SAMPLE')");
  });

  it('-N/-T 生成 NOT 子句', () => {
    const sql = buildResolveSql(baseOpts({ excludeSchemas: ['SYS%'], excludeTables: ['tmp_*'] }));
    expect(sql).toContain("NOT UPPER(OWNER) LIKE UPPER('SYS%')");
    expect(sql).toContain("NOT (1=1 AND UPPER(TABLE_NAME) LIKE UPPER('tmp_%'))");
  });

  it('转义单引号防注入', () => {
    const sql = buildResolveSql(baseOpts({ tables: ["x'y"] }));
    expect(sql).toContain("UPPER(TABLE_NAME) LIKE UPPER('x''y')");
  });
});

describe('orderByDependency (FK 拓扑排序, 父表在前)', () => {
  it('父子: child 依赖 parent → parent 在前', () => {
    const { order, cyclic } = orderByDependency(['C', 'P'], [{ child: 'C', parent: 'P' }]);
    expect(order).toEqual(['P', 'C']);
    expect(cyclic).toBe(false);
  });
  it('链 A→B→C: 最底层依赖最先', () => {
    const { order } = orderByDependency(
      ['A', 'B', 'C'],
      [
        { child: 'A', parent: 'B' },
        { child: 'B', parent: 'C' },
      ]
    );
    expect(order).toEqual(['C', 'B', 'A']);
  });
  it('无边: 保持输入顺序', () => {
    expect(orderByDependency(['X', 'Y', 'Z'], []).order).toEqual(['X', 'Y', 'Z']);
  });
  it('循环 A↔B: cyclic=true 且不丢表', () => {
    const { order, cyclic } = orderByDependency(
      ['A', 'B'],
      [
        { child: 'A', parent: 'B' },
        { child: 'B', parent: 'A' },
      ]
    );
    expect(cyclic).toBe(true);
    expect(order.sort()).toEqual(['A', 'B']);
  });
  it('自引用 FK 忽略 (不影响序, 不算环)', () => {
    const { order, cyclic } = orderByDependency(['T'], [{ child: 'T', parent: 'T' }]);
    expect(order).toEqual(['T']);
    expect(cyclic).toBe(false);
  });
  it('指向集合外的边忽略', () => {
    const { order } = orderByDependency(['A'], [{ child: 'A', parent: 'OUTSIDE' }]);
    expect(order).toEqual(['A']);
  });
});

/**
 * 查询引擎 - 执行 SQL
 *
 * - query(sql): 走 resultSet 游标, getRows(batch) 分批读取, 返回 async 迭代器
 * - exec(sql):  DML/DDL, 返回 rowsAffected
 *
 * 判定: execute 返回含 resultSet → 查询; 否则视为 DML.
 */

import dmdb from 'dmdb';
import type { Connection } from './connection';
import type { ColumnMeta, QueryResult, Row, StatementResult } from './types';
import { mapError } from './error-mapper';

const DEFAULT_BATCH = 1000;

// CLI 取数策略 (全局, 单进程安全):
// - CLOB → 字符串 (否则 resultSet 下是 Lob 对象, 渲染成 "[object Object]"; `\sv`/`\sf` 也依赖此)
// - NUMBER → 字符串 (避免大整数/高精度被 JS double 截断成科学计数法)
// - BLOB → Buffer (否则也是 Lob 对象; cellToString 再转 0x 十六进制, 与 varbinary 一致)
// 代价: 巨大 LOB 会整列入内存 -- CLI 交互场景可接受 (psql 同样取全文) , 海量导出请用 \copy / 选列.
const d = dmdb as unknown as {
  fetchAsString: number[];
  fetchAsBuffer: number[];
  CLOB: number;
  NUMBER: number;
  BLOB: number;
};
d.fetchAsString = [d.CLOB, d.NUMBER];
d.fetchAsBuffer = [d.BLOB];

/**
 * 执行单条语句, 自动区分查询 / DML.
 */
export async function runStatement(
  conn: Connection,
  sql: string,
  binds: unknown[] = [],
  batch = DEFAULT_BATCH,
  autoCommit = true,
  // 默认 false: dmdb 的 metaData 默认只含列名 (无 dbTypeName) ; 仅 dmdump 等需要按列类型
  // 决策的调用方开启, 拿回 dbTypeName/precision/scale/nullable. 对 dmsql 显示路径无影响.
  extendedMetaData = false,
  // 指定列按字符串精确取回。dmdump 用于 TIMESTAMP(N)/WITH TIME ZONE，避免 JS Date
  // 截断到毫秒并丢失原时区；其它调用方不传时保持原行为。
  fetchAsStringColumns: string[] = []
): Promise<StatementResult> {
  const raw = conn.raw();
  let result: dmdb.Result<Row>;
  try {
    result = await raw.execute<Row>(sql, binds, {
      resultSet: true,
      outFormat: dmdb.OUT_FORMAT_OBJECT,
      autoCommit,
      // dmdb 类型未声明 extendedMetaData (node-oracledb 风格扩展) , 故经 unknown 透传
      ...(extendedMetaData ? ({ extendedMetaData: true } as Record<string, unknown>) : {}),
      ...(fetchAsStringColumns.length > 0
        ? {
            fetchInfo: Object.fromEntries(
              fetchAsStringColumns.map((name) => [name, { type: dmdb.STRING }])
            ),
          }
        : {}),
    } as dmdb.ExecuteOptions);
  } catch (error) {
    throw mapError(error, sql);
  }

  const rs = result.resultSet;
  if (rs) {
    const columns: ColumnMeta[] = normalizeMeta(result.metaData);
    return {
      kind: 'query',
      columns,
      rows: iterateResultSet(rs, batch, sql),
    } satisfies QueryResult;
  }

  return {
    kind: 'exec',
    rowsAffected: result.rowsAffected ?? 0,
  };
}

/** 把 resultSet 包装为 async 迭代器, 按 batch 分批 getRows, 结束后关闭 */
async function* iterateResultSet(
  rs: dmdb.ResultSet<Row>,
  batch: number,
  sql: string
): AsyncGenerator<Row> {
  try {
    for (;;) {
      let rows: Row[];
      try {
        rows = await rs.getRows(batch);
      } catch (error) {
        throw mapError(error, sql);
      }
      if (!rows || rows.length === 0) {
        break;
      }
      for (const row of rows) {
        yield row;
      }
      if (rows.length < batch) {
        break;
      }
    }
  } finally {
    try {
      await rs.close();
    } catch {
      // 忽略关闭错误
    }
  }
}

/** metaData 可能是一维或二维 (多结果集) , M1 只取一维 */
function normalizeMeta(
  meta: dmdb.Result<Row>['metaData']
): ColumnMeta[] {
  if (!meta || meta.length === 0) {
    return [];
  }
  const first = meta[0];
  const list = Array.isArray(first) ? first : (meta as dmdb.Metadata[]);
  return list.map((m) => ({
    name: m.name,
    dbTypeName: m.dbTypeName,
    precision: m.precision,
    scale: m.scale,
    nullable: m.nullable,
  }));
}

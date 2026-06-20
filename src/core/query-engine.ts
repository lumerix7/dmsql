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

/**
 * 执行单条语句, 自动区分查询 / DML.
 *
 * fetchClobAsString: 仅 `\sv`/`\sf` 源码列 (CLOB) 用, 按需把该列以字符串取回;
 * 否则 resultSet 下 CLOB 是 Lob 对象, 会渲染成 "[object Object]". 普通查询保持
 * 默认 (Lob), 避免把大 CLOB 全量读入内存. 源码查询固定取列名 TEXT.
 */
export async function runStatement(
  conn: Connection,
  sql: string,
  binds: unknown[] = [],
  batch = DEFAULT_BATCH,
  autoCommit = true,
  fetchClobAsString = false
): Promise<StatementResult> {
  const raw = conn.raw();
  let result: dmdb.Result<Row>;
  try {
    result = await raw.execute<Row>(sql, binds, {
      resultSet: true,
      outFormat: dmdb.OUT_FORMAT_OBJECT,
      autoCommit,
      ...(fetchClobAsString
        ? { fetchInfo: { TEXT: { type: (dmdb as unknown as { STRING: number }).STRING } } }
        : {}),
    });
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

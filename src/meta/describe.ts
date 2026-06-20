/**
 * \d <pattern> 表/视图结构渲染 (对齐 psql) , 两路 (runner / shell) 通用.
 *
 * pattern 支持通配: 先用 resolveRelations 解析出所有匹配的关系 (表/视图) , 再对每个
 * 输出多区块详情 (列 + 索引 + 主键 + 外键 + 检查约束) ; 视图只有列区块. 空区块跳过.
 * 行数都很小, 物化为数组判空后交 renderResult 渲染.
 */

import chalk from 'chalk';
import { runStatement } from '../core/query-engine';
import type { Connection } from '../core/connection';
import { renderResult } from '../render';
import type { RenderOptions, Row } from '../core/types';
import {
  resolveRelations,
  describeTable,
  describeIndexes,
  describePrimaryKey,
  describeForeignKeys,
  describeChecks,
} from './catalog';

export interface DescribeSpec {
  owner: string;
  name: string;
  verbose: boolean;
}

interface Section {
  title: string;
  sql: string;
}

function sectionsFor(owner: string, name: string, verbose: boolean): Section[] {
  return [
    { title: '', sql: describeTable(owner, name, verbose) },
    { title: 'Indexes', sql: describeIndexes(owner, name) },
    { title: 'Primary key', sql: describePrimaryKey(owner, name) },
    { title: 'Foreign-key constraints', sql: describeForeignKeys(owner, name) },
    { title: 'Check constraints', sql: describeChecks(owner, name) },
  ];
}

export async function renderDescribe(
  conn: Connection,
  spec: DescribeSpec,
  render: RenderOptions,
  out: NodeJS.WritableStream,
  opts: { autoCommit?: boolean; echoSql?: (sql: string) => void } = {}
): Promise<void> {
  const { autoCommit = true, echoSql } = opts;

  // 1) 解析 pattern → 匹配的关系列表 (表/视图)
  const resolveSql = resolveRelations(spec.owner, spec.name);
  if (echoSql) echoSql(resolveSql);
  const res = await runStatement(conn, resolveSql, [], undefined, autoCommit);
  const rels: { owner: string; name: string; type: string }[] = [];
  if (res.kind === 'query') {
    for await (const row of res.rows) {
      rels.push({
        owner: String(row.OWNER ?? ''),
        name: String(row.OBJECT_NAME ?? ''),
        type: String(row.OBJECT_TYPE ?? 'TABLE'),
      });
    }
  }
  // 写文件 (\o) 时关色, 避免 ANSI 码进文件; 经 pager 的临时文件仍是彩色 (color 已为真)
  const paint = (s: string): string => (render.color ? chalk.gray(s) : s);
  if (rels.length === 0) {
    out.write(paint(`Did not find any relation named "${spec.owner}.${spec.name}".\n`));
    return;
  }

  // 2) 逐个关系输出详情 (多个之间空行分隔)
  for (let r = 0; r < rels.length; r++) {
    if (r > 0) out.write('\n');
    await renderOne(conn, rels[r], spec.verbose, render, out, autoCommit, echoSql);
  }
}

async function renderOne(
  conn: Connection,
  rel: { owner: string; name: string; type: string },
  verbose: boolean,
  render: RenderOptions,
  out: NodeJS.WritableStream,
  autoCommit: boolean,
  echoSql?: (sql: string) => void
): Promise<void> {
  // 写文件 (\o) 时关色 (render.color 已为 false) , 避免装饰文字带 ANSI 码进文件
  const paint = (s: string): string => (render.color ? chalk.gray(s) : s);
  const label = rel.type === 'VIEW' ? 'View' : 'Table';
  out.write(paint(`${label} "${rel.owner}.${rel.name}"\n`));
  const sections = sectionsFor(rel.owner, rel.name, verbose);
  for (let idx = 0; idx < sections.length; idx++) {
    // 视图无索引/约束, 跳过列以外的区块 (省去无谓查询)
    if (rel.type === 'VIEW' && idx > 0) break;
    const sec = sections[idx];
    if (echoSql) echoSql(sec.sql);
    const result = await runStatement(conn, sec.sql, [], undefined, autoCommit);
    if (result.kind !== 'query') continue;
    const rows: Row[] = [];
    for await (const row of result.rows) rows.push(row);
    if (rows.length === 0) continue; // 空区块跳过 (列区块此时必非空: 关系已解析存在)
    if (sec.title) out.write(paint(`\n${sec.title}:\n`));
    await renderResult({ kind: 'query', columns: result.columns, rows: toGen(rows) }, render, out);
  }
}

async function* toGen(rows: Row[]): AsyncGenerator<Row> {
  for (const r of rows) yield r;
}

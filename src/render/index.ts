/**
 * 渲染分派 - 依据 format 选择渲染器
 */

import type { QueryResult, RenderOptions } from '../core/types';
import { renderAligned, renderWrapped, renderUnaligned, renderExpanded } from './table';
import { renderCsv, renderTsv, renderJson } from './formats';

/** 渲染查询结果到指定输出流, 返回行数 */
export async function renderResult(
  result: QueryResult,
  opts: RenderOptions,
  out: NodeJS.WritableStream
): Promise<number> {
  switch (opts.format) {
    case 'csv':
      return renderCsv(result.columns, result.rows, opts, out);
    case 'tsv':
      return renderTsv(result.columns, result.rows, opts, out);
    case 'json':
      return renderJson(result.columns, result.rows, opts, out);
    case 'unaligned':
      return renderUnaligned(result.columns, result.rows, opts, out);
    case 'wrapped':
      // 扩展显示优先 (对齐 psql \x) ; 否则按目标宽度折行
      return opts.expanded
        ? renderExpanded(result.columns, result.rows, opts, out)
        : renderWrapped(result.columns, result.rows, opts, out);
    case 'aligned':
    default:
      // 扩展显示仅对对齐格式生效 (对齐 psql \x)
      return opts.expanded
        ? renderExpanded(result.columns, result.rows, opts, out)
        : renderAligned(result.columns, result.rows, opts, out);
  }
}

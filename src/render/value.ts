/**
 * 单元格取值格式化
 */

import type { ColumnMeta } from '../core/types';

/** 把任意值转为显示字符串；null/undefined 返回 null（由调用方决定 NULL 串） */
export function cellToString(val: unknown): string | null {
  if (val === null || val === undefined) return null;
  if (val instanceof Date) return formatDate(val);
  if (Buffer.isBuffer(val)) return '0x' + val.toString('hex').toUpperCase();
  if (typeof val === 'object') return JSON.stringify(val);
  return String(val);
}

function formatDate(d: Date): string {
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  const ms = d.getMilliseconds();
  return ms ? `${date} ${time}.${pad(ms, 3)}` : `${date} ${time}`;
}

/** 依据列类型判断是否数值列（用于右对齐） */
export function isNumericColumn(col: ColumnMeta): boolean {
  const t = (col.dbTypeName ?? '').toUpperCase();
  return /INT|NUMBER|NUMERIC|DEC|DOUBLE|FLOAT|REAL|BIT/.test(t);
}

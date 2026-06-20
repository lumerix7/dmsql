/**
 * 单元格取值格式化
 */

import type { ColumnMeta } from '../core/types';

/** 把任意值转为显示字符串; null/undefined 返回 null (由调用方决定 NULL 串)  */
export function cellToString(val: unknown): string | null {
  if (val === null || val === undefined) return null;
  if (typeof val === 'string') return val;
  // BIGINT 列: dmdb 可能返回 JS bigint; 直接转十进制串, 不能进 JSON.stringify (会抛)
  if (typeof val === 'bigint') return val.toString();
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  if (val instanceof Date) return formatDate(val);
  if (Buffer.isBuffer(val)) return '0x' + val.toString('hex').toUpperCase();
  // 对象 (驱动的数值/大整数包装, Lob 等) : 优先其自定义 toString; 否则 BigInt 安全的 JSON
  const s = String(val);
  if (s !== '[object Object]') return s;
  try {
    return JSON.stringify(val, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
  } catch {
    return s;
  }
}

function formatDate(d: Date): string {
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  const ms = d.getMilliseconds();
  return ms ? `${date} ${time}.${pad(ms, 3)}` : `${date} ${time}`;
}

/** 依据列类型判断是否数值列 (用于右对齐)  */
export function isNumericColumn(col: ColumnMeta): boolean {
  const t = (col.dbTypeName ?? '').toUpperCase();
  return /INT|NUMBER|NUMERIC|DEC|DOUBLE|FLOAT|REAL|BIT/.test(t);
}

/**
 * psql 风格对齐表格渲染
 *
 *  ID | NAME
 * ----+-------
 *   1 | alice
 *   2 | bob
 * (2 rows)
 */

import chalk from 'chalk';
import type { ColumnMeta, RenderOptions, Row } from '../core/types';
import { cellToString, isNumericColumn } from './value';

/** 线条主题：竖线 v、横线 h、border1 交叉 cross、border2 三排拐角 */
interface Theme {
  v: string;
  h: string;
  cross: string;
  corners: {
    top: { l: string; m: string; r: string };
    mid: { l: string; m: string; r: string };
    bottom: { l: string; m: string; r: string };
  };
}

const THEMES: Record<'ascii' | 'unicode', Theme> = {
  ascii: {
    v: '|',
    h: '-',
    cross: '+',
    corners: {
      top: { l: '+', m: '+', r: '+' },
      mid: { l: '+', m: '+', r: '+' },
      bottom: { l: '+', m: '+', r: '+' },
    },
  },
  unicode: {
    v: '│',
    h: '─',
    cross: '┼',
    corners: {
      top: { l: '┌', m: '┬', r: '┐' },
      mid: { l: '├', m: '┼', r: '┤' },
      bottom: { l: '└', m: '┴', r: '┘' },
    },
  },
};

/** 收集全部行后渲染对齐表格，返回行数 */
export async function renderAligned(
  columns: ColumnMeta[],
  rows: AsyncIterable<Row>,
  opts: RenderOptions,
  out: NodeJS.WritableStream
): Promise<number> {
  const colNames = columns.map((c) => c.name);
  const numeric = columns.map(isNumericColumn);

  // 收集所有单元格文本
  const matrix: string[][] = [];
  for await (const row of rows) {
    matrix.push(
      colNames.map((name) => {
        const s = cellToString(row[name]);
        return s === null ? opts.nullStr : s;
      })
    );
  }

  // 计算列宽
  const widths = colNames.map((name, i) => {
    let w = opts.tuplesOnly ? 0 : displayWidth(name);
    for (const r of matrix) w = Math.max(w, displayWidth(r[i]));
    return w;
  });

  const useColor = opts.color;
  const b = opts.border;
  const t = THEMES[opts.lineStyle] ?? THEMES.ascii;

  // 列分隔与外框竖线
  const colSep = b === 0 ? ' ' : ` ${t.v} `;
  const left = b === 2 ? `${t.v} ` : '';
  const right = b === 2 ? ` ${t.v}` : '';

  const rowText = (cells: string[]) =>
    left + cells.map((c, i) => pad(c, widths[i], numeric[i])).join(colSep) + right;

  // 横向分隔线；pos 决定 border 2 的拐角（top/mid/bottom）
  const ruleLine = (pos: 'top' | 'mid' | 'bottom'): string => {
    const last = widths.length - 1;
    const segs = widths.map((w, i) => {
      // 每列横线长度 = 列宽 + 两侧 padding 空格数。
      // border=2：外框 '|' 两侧各 1 空格 → 恒为 2。
      // border=1：' | ' 的左半空格归左列、右半归右列；首尾列无外框故只有内侧 1 个（单列则为 0）。
      const pad = b === 2 ? 2 : (i > 0 ? 1 : 0) + (i < last ? 1 : 0);
      return t.h.repeat(w + pad);
    });
    if (b === 2) {
      const c = t.corners[pos];
      return c.l + segs.join(c.m) + c.r;
    }
    return segs.join(t.cross);
  };
  const writeRule = (pos: 'top' | 'mid' | 'bottom') =>
    out.write((useColor ? chalk.gray(ruleLine(pos)) : ruleLine(pos)) + '\n');

  if (b === 2 && !opts.tuplesOnly) writeRule('top');

  // 表头
  if (!opts.tuplesOnly) {
    const header = rowText(colNames);
    out.write((useColor ? chalk.bold(header) : header) + '\n');
    if (b >= 1) writeRule('mid');
  }

  // 数据行
  for (const r of matrix) {
    out.write(rowText(r) + '\n');
  }

  // 外框底
  if (b === 2 && !opts.tuplesOnly) writeRule('bottom');

  // 页脚
  if (!opts.tuplesOnly) {
    const footer = `(${matrix.length} ${matrix.length === 1 ? 'row' : 'rows'})`;
    out.write((useColor ? chalk.gray(footer) : footer) + '\n');
  }

  return matrix.length;
}

/** 扩展显示（每行记录纵向展开，对齐 psql \x） */
export async function renderExpanded(
  columns: ColumnMeta[],
  rows: AsyncIterable<Row>,
  opts: RenderOptions,
  out: NodeJS.WritableStream
): Promise<number> {
  const colNames = columns.map((c) => c.name);
  const labelWidth = colNames.reduce((m, n) => Math.max(m, displayWidth(n)), 0);

  let count = 0;
  for await (const row of rows) {
    count++;
    if (!opts.tuplesOnly) {
      const title = `[ RECORD ${count} ]`;
      out.write((opts.color ? chalk.gray(title) : title) + '\n');
    }
    for (const name of colNames) {
      const s = cellToString(row[name]);
      const val = s === null ? opts.nullStr : s;
      out.write(`${pad(name, labelWidth, false)} | ${val}\n`);
    }
  }

  if (!opts.tuplesOnly) {
    out.write(`(${count} ${count === 1 ? 'row' : 'rows'})\n`);
  }
  return count;
}

/** 非对齐（-A）：字段以分隔符连接，无 padding */
export async function renderUnaligned(
  columns: ColumnMeta[],
  rows: AsyncIterable<Row>,
  opts: RenderOptions,
  out: NodeJS.WritableStream
): Promise<number> {
  const colNames = columns.map((c) => c.name);
  const sep = opts.fieldSeparator;

  if (!opts.tuplesOnly) {
    out.write(colNames.join(sep) + '\n');
  }

  let count = 0;
  for await (const row of rows) {
    const line = colNames
      .map((name) => {
        const s = cellToString(row[name]);
        return s === null ? opts.nullStr : s;
      })
      .join(sep);
    out.write(line + '\n');
    count++;
  }

  if (!opts.tuplesOnly) {
    out.write(`(${count} ${count === 1 ? 'row' : 'rows'})\n`);
  }
  return count;
}

/** 左/右对齐填充 */
function pad(s: string, width: number, right: boolean): string {
  const gap = width - displayWidth(s);
  if (gap <= 0) return s;
  const fill = ' '.repeat(gap);
  return right ? fill + s : s + fill;
}

/** 显示宽度：CJK 全角字符按 2 计 */
function displayWidth(s: string): number {
  let w = 0;
  for (const ch of s) {
    w += isWide(ch.codePointAt(0) ?? 0) ? 2 : 1;
  }
  return w;
}

function isWide(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

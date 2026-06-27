/**
 * psql 风格对齐表格渲染
 *
 *  ID | NAME
 * ----+-------
 *   1 | example
 *   2 | sample
 * (2 rows)
 */

import chalk from 'chalk';
import type { ColumnMeta, RenderOptions, Row } from '../core/types';
import { cellToString, isNumericColumn } from './value';

/** 线条主题: 竖线 v, 横线 h, border1 交叉 cross, border2 三排拐角 */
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

/** 收集全部行后渲染对齐表格, 返回行数 */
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

  if (opts.format === 'aligned' && shouldAutoWrap(widths, opts, opts.border, out)) {
    if (minimumWrappedWidth(widths.length, opts.border) > targetWidth(opts)) {
      return renderExpanded(columns, rowsFromMatrix(colNames, matrix), opts, out);
    }
    return renderWrapped(columns, rowsFromMatrix(colNames, matrix), opts, out);
  }

  const useColor = opts.color;
  const b = opts.border;
  const t = THEMES[opts.lineStyle] ?? THEMES.ascii;

  // 列分隔与外框竖线
  const colSep = b === 0 ? ' ' : ` ${t.v} `;
  const left = b === 2 ? `${t.v} ` : '';
  const right = b === 2 ? ` ${t.v}` : '';

  const rowText = (cells: string[]) =>
    left + cells.map((c, i) => pad(c, widths[i], numeric[i])).join(colSep) + right;

  // 横向分隔线; pos 决定 border 2 的拐角 (top/mid/bottom)
  const ruleLine = (pos: 'top' | 'mid' | 'bottom'): string => {
    const last = widths.length - 1;
    const segs = widths.map((w, i) => {
      // 每列横线长度 = 列宽 + 两侧 padding 空格数.
      // border=2: 外框 '|' 两侧各 1 空格 → 恒为 2.
      // border=1: ' | ' 的左半空格归左列, 右半归右列; 首尾列无外框故只有内侧 1 个 (单列则为 0) .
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

/**
 * wrapped 格式 (对齐 psql format=wrapped) : 同 aligned, 但当表宽超过目标宽度时,
 * 反复收窄最宽的列并把单元格文本按列宽折行, 续行末尾以 `+` 标记.
 * 目标宽度 = opts.columns(>0) || 终端列数 || 80. 内容本就放得下时输出与 aligned 完全一致.
 */
export async function renderWrapped(
  columns: ColumnMeta[],
  rows: AsyncIterable<Row>,
  opts: RenderOptions,
  out: NodeJS.WritableStream
): Promise<number> {
  const colNames = columns.map((c) => c.name);
  const numeric = columns.map(isNumericColumn);

  const matrix: string[][] = [];
  for await (const row of rows) {
    matrix.push(
      colNames.map((name) => {
        const s = cellToString(row[name]);
        return s === null ? opts.nullStr : s;
      })
    );
  }

  // 自然列宽 (同 aligned)
  const widths = colNames.map((name, i) => {
    let w = opts.tuplesOnly ? 0 : displayWidth(name);
    for (const r of matrix) w = Math.max(w, displayWidth(r[i]));
    return w;
  });

  const b = opts.border;
  const last = widths.length - 1;
  // 固定开销: 列间分隔 + 外框
  const sepWidth = b === 0 ? 1 : 3; // ' ' 或 ' | '
  const frame = b === 2 ? 4 : 0; // '| ' + ' |'
  const overhead = (widths.length - 1) * sepWidth + frame;

  const target = opts.columns && opts.columns > 0 ? opts.columns : process.stdout.columns || 80;
  const MIN = 3;
  const avail = Math.max(MIN, target - overhead);

  // 反复收窄最宽列, 直到放得下或都到下限
  let guard = 0;
  const sum = (): number => widths.reduce((a, w) => a + w, 0);
  while (sum() > avail && guard++ < 100000) {
    let idx = -1;
    let max = MIN;
    for (let i = 0; i < widths.length; i++) {
      if (widths[i] > max) {
        max = widths[i];
        idx = i;
      }
    }
    if (idx === -1) break; // 都到下限, 无法再收窄
    widths[idx]--;
  }

  const useColor = opts.color;
  const t = THEMES[opts.lineStyle] ?? THEMES.ascii;
  const marker = '+'; // 续行标记 (放在分隔区, 不占列宽, 不破坏与分隔线对齐)

  // 输出一"逻辑行" (可能折成多"物理行")
  const writeRow = (cells: string[]): void => {
    const segs = cells.map((c, i) => wrapCell(c, widths[i]));
    const lineCount = segs.reduce((m, s) => Math.max(m, s.length), 1);
    for (let k = 0; k < lineCount; k++) {
      let line = b === 2 ? `${t.v} ` : '';
      for (let i = 0; i <= last; i++) {
        const seg = segs[i][k] ?? '';
        const cont = segs[i].length > k + 1; // 本格之后还有续行
        line += pad(seg, widths[i], numeric[i]);
        if (i < last) {
          line += b === 0 ? (cont ? marker : ' ') : (cont ? marker : ' ') + t.v + ' ';
        } else if (b === 2) {
          line += (cont ? marker : ' ') + t.v;
        } else if (cont) {
          line += marker; // 无右框时, 末列续行标记直接附在末尾
        }
      }
      out.write(line + '\n');
    }
  };

  const ruleLine = (pos: 'top' | 'mid' | 'bottom'): string => {
    const segs = widths.map((w, i) => {
      const padN = b === 2 ? 2 : (i > 0 ? 1 : 0) + (i < last ? 1 : 0);
      return t.h.repeat(w + padN);
    });
    if (b === 2) {
      const c = t.corners[pos];
      return c.l + segs.join(c.m) + c.r;
    }
    return segs.join(t.cross);
  };
  const writeRule = (pos: 'top' | 'mid' | 'bottom'): void => {
    out.write((useColor ? chalk.gray(ruleLine(pos)) : ruleLine(pos)) + '\n');
  };

  if (b === 2 && !opts.tuplesOnly) writeRule('top');
  if (!opts.tuplesOnly) {
    writeRow(colNames);
    if (b >= 1) writeRule('mid');
  }
  for (const r of matrix) writeRow(r);
  if (b === 2 && !opts.tuplesOnly) writeRule('bottom');
  if (!opts.tuplesOnly) {
    const footer = `(${matrix.length} ${matrix.length === 1 ? 'row' : 'rows'})`;
    out.write((useColor ? chalk.gray(footer) : footer) + '\n');
  }
  return matrix.length;
}

/** 按显示宽度把文本折成不超过 width 的若干段 (含硬换行 \n; CJK 全角按 2 计)  */
function wrapCell(s: string, width: number): string[] {
  if (width <= 0) return [s];
  const out: string[] = [];
  for (const hard of s.split('\n')) {
    let cur = '';
    let curW = 0;
    for (const ch of hard) {
      const w = isWide(ch.codePointAt(0) ?? 0) ? 2 : 1;
      if (curW + w > width && cur !== '') {
        out.push(cur);
        cur = '';
        curW = 0;
      }
      cur += ch;
      curW += w;
    }
    out.push(cur);
  }
  return out.length ? out : [''];
}

/**
 * \x auto (对齐 psql) : 表的自然宽度超过目标宽度时转扩展显示, 否则用 base (aligned/wrapped) .
 * 需要先物化以量宽; 量完用同一批数据走选中的渲染器.
 */
export async function renderAuto(
  columns: ColumnMeta[],
  rows: AsyncIterable<Row>,
  opts: RenderOptions,
  out: NodeJS.WritableStream,
  base: 'aligned' | 'wrapped'
): Promise<number> {
  const colNames = columns.map((c) => c.name);
  const data: Row[] = [];
  for await (const r of rows) data.push(r);

  const widths = colNames.map((name) => {
    let w = opts.tuplesOnly ? 0 : displayWidth(name);
    for (const r of data) {
      const s = cellToString(r[name]);
      w = Math.max(w, displayWidth(s === null ? opts.nullStr : s));
    }
    return w;
  });
  const b = opts.border;
  const sepWidth = b === 0 ? 1 : 3;
  const frame = b === 2 ? 4 : 0;
  const total = widths.reduce((a, w) => a + w, 0) + (widths.length - 1) * sepWidth + frame;
  const target = opts.columns && opts.columns > 0 ? opts.columns : process.stdout.columns || 80;

  const gen = async function* (): AsyncGenerator<Row> {
    for (const r of data) yield r;
  };
  if (total > target) return renderExpanded(columns, gen(), opts, out);
  return base === 'wrapped'
    ? renderWrapped(columns, gen(), opts, out)
    : renderAligned(columns, gen(), opts, out);
}

/** 扩展显示 (每行记录纵向展开, 对齐 psql \x)  */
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

/** 非对齐 (-A) : 字段以分隔符连接, 无 padding */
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

/** 显示宽度: CJK 全角字符按 2 计 */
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

function shouldAutoWrap(
  widths: number[],
  opts: RenderOptions,
  border: 0 | 1 | 2,
  out: NodeJS.WritableStream
): boolean {
  if (opts.tuplesOnly) return false;
  const explicitTarget = Boolean(opts.columns && opts.columns > 0);
  const terminalTarget = out === process.stdout && Boolean(process.stdout.isTTY);
  const pagerTarget = out !== process.stdout && Boolean(process.stdout.isTTY && opts.color);
  if (!explicitTarget && !terminalTarget && !pagerTarget) return false;
  return tableWidth(widths, border) > targetWidth(opts);
}

function tableWidth(widths: number[], border: 0 | 1 | 2): number {
  const sepWidth = border === 0 ? 1 : 3;
  const frame = border === 2 ? 4 : 0;
  return widths.reduce((a, w) => a + w, 0) + Math.max(0, widths.length - 1) * sepWidth + frame;
}

function minimumWrappedWidth(columnCount: number, border: 0 | 1 | 2): number {
  const sepWidth = border === 0 ? 1 : 3;
  const frame = border === 2 ? 4 : 0;
  return columnCount * 3 + Math.max(0, columnCount - 1) * sepWidth + frame;
}

function targetWidth(opts: RenderOptions): number {
  return opts.columns && opts.columns > 0 ? opts.columns : process.stdout.columns || 80;
}

async function* rowsFromMatrix(colNames: string[], matrix: string[][]): AsyncGenerator<Row> {
  for (const cells of matrix) {
    const row: Row = {};
    for (let i = 0; i < colNames.length; i++) row[colNames[i]] = cells[i];
    yield row;
  }
}

/**
 * REPL 内 \pset / \x 的渲染选项更新 (纯函数, 便于测试)
 */

import type { OutputFormat, RenderOptions } from '../core/types';

const FORMATS: OutputFormat[] = ['aligned', 'force-aligned', 'wrapped', 'unaligned', 'csv', 'tsv', 'json'];

export function isOn(v: string | undefined): boolean {
  return v !== undefined && /^(on|true|1|yes)$/i.test(v);
}

export interface PsetResult {
  render: RenderOptions;
  message: string;
}

export function describePset(render: RenderOptions, key?: string, pagerOn?: boolean): string {
  const entries: Record<string, string> = {
    format: render.format,
    columns: render.columns && render.columns > 0 ? String(render.columns) : '0',
    null: render.nullStr,
    fieldsep: render.fieldSeparator,
    border: String(render.border),
    linestyle: render.lineStyle,
    expanded: render.expandedAuto ? 'auto' : render.expanded ? 'on' : 'off',
    tuples_only: render.tuplesOnly ? 'on' : 'off',
  };
  if (pagerOn !== undefined) entries.pager = pagerOn ? 'on' : 'off';
  if (key) {
    const k = key.toLowerCase();
    if (!(k in entries)) throw new Error(`unknown \\pset option: ${key}`);
    return describePsetKey(k, entries[k]);
  }
  return Object.entries(entries)
    .map(([k, v]) => `${k.padEnd(25)}${formatPsetValue(k, v)}`)
    .join('\n');
}

function describePsetKey(key: string, value: string): string {
  switch (key) {
    case 'format':
      return `Output format is ${value}.`;
    case 'columns':
      return value === '0' ? 'Target width is unset.' : `Target width is ${value}.`;
    case 'null':
      return `Null display is "${value}".`;
    case 'fieldsep':
      return `Field separator is "${value}".`;
    case 'border':
      return `Border style is ${value}.`;
    case 'linestyle':
      return `Line style is ${value}.`;
    case 'expanded':
      return value === 'auto'
        ? 'Expanded display is used automatically.'
        : `Expanded display is ${value}.`;
    case 'tuples_only':
      return `Tuples only is ${value}.`;
    case 'pager':
      return value === 'off' ? 'Pager usage is off.' : 'Pager is used for long output.';
    default:
      return `${key}: ${value}`;
  }
}

function formatPsetValue(key: string, value: string): string {
  if (key === 'null') return `'${value}'`;
  if (key === 'fieldsep') return `'${value}'`;
  if (key === 'pager') return value === 'on' ? '1' : '0';
  return value;
}

/**
 * 应用一个 \pset key [val], 返回新的渲染选项与提示信息.
 * 支持: format / null / fieldsep / border / expanded / tuples_only.
 */
export function applyPset(
  render: RenderOptions,
  key: string,
  val: string | undefined
): PsetResult {
  const k = key.toLowerCase();
  const next = { ...render };

  switch (k) {
    case 'format': {
      const f = (val ?? '').toLowerCase();
      if (!FORMATS.includes(f as OutputFormat)) {
        throw new Error(`format must be one of ${FORMATS.join('|')}`);
      }
      next.format = f as OutputFormat;
      return { render: next, message: describePsetKey('format', f) };
    }
    case 'null':
      next.nullStr = val ?? '';
      return { render: next, message: describePsetKey('null', next.nullStr) };
    case 'columns': {
      const n = parseInt(val ?? '', 10);
      if (Number.isNaN(n) || n < 0) throw new Error('columns must be a non-negative integer');
      next.columns = n; // 0 = 自动 (终端宽度)
      return { render: next, message: describePsetKey('columns', String(n)) };
    }
    case 'fieldsep':
      next.fieldSeparator = val ?? '|';
      return { render: next, message: describePsetKey('fieldsep', next.fieldSeparator) };
    case 'border': {
      const n = parseInt(val ?? '', 10);
      if (n !== 0 && n !== 1 && n !== 2) throw new Error('border must be 0|1|2');
      next.border = n;
      return { render: next, message: describePsetKey('border', String(n)) };
    }
    case 'linestyle': {
      const v = (val ?? '').toLowerCase();
      if (v !== 'ascii' && v !== 'unicode') throw new Error('linestyle must be ascii|unicode');
      next.lineStyle = v;
      return { render: next, message: describePsetKey('linestyle', v) };
    }
    case 'expanded':
    case 'x': {
      if ((val ?? '').toLowerCase() === 'auto') {
        next.expanded = false;
        next.expandedAuto = true;
        return { render: next, message: describePsetKey('expanded', 'auto') };
      }
      next.expanded = val === undefined ? !render.expanded : isOn(val);
      next.expandedAuto = false; // 显式 on/off/toggle 清除 auto
      return { render: next, message: describePsetKey('expanded', next.expanded ? 'on' : 'off') };
    }
    case 'tuples_only':
    case 't': {
      next.tuplesOnly = val === undefined ? !render.tuplesOnly : isOn(val);
      return { render: next, message: describePsetKey('tuples_only', next.tuplesOnly ? 'on' : 'off') };
    }
    default:
      throw new Error(`unknown \\pset option: ${key}`);
  }
}

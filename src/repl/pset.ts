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
      return { render: next, message: `output format: ${f}` };
    }
    case 'null':
      next.nullStr = val ?? '';
      return { render: next, message: `null display: "${next.nullStr}"` };
    case 'columns': {
      const n = parseInt(val ?? '', 10);
      if (Number.isNaN(n) || n < 0) throw new Error('columns must be a non-negative integer');
      next.columns = n; // 0 = 自动 (终端宽度)
      return { render: next, message: `target width (columns): ${n === 0 ? 'auto' : n}` };
    }
    case 'fieldsep':
      next.fieldSeparator = val ?? '|';
      return { render: next, message: `field separator: "${next.fieldSeparator}"` };
    case 'border': {
      const n = parseInt(val ?? '', 10);
      if (n !== 0 && n !== 1 && n !== 2) throw new Error('border must be 0|1|2');
      next.border = n;
      return { render: next, message: `border: ${n}` };
    }
    case 'linestyle': {
      const v = (val ?? '').toLowerCase();
      if (v !== 'ascii' && v !== 'unicode') throw new Error('linestyle must be ascii|unicode');
      next.lineStyle = v;
      return { render: next, message: `linestyle: ${v}` };
    }
    case 'expanded':
    case 'x': {
      if ((val ?? '').toLowerCase() === 'auto') {
        next.expanded = false;
        next.expandedAuto = true;
        return { render: next, message: 'expanded display: auto' };
      }
      next.expanded = val === undefined ? !render.expanded : isOn(val);
      next.expandedAuto = false; // 显式 on/off/toggle 清除 auto
      return { render: next, message: `expanded display: ${next.expanded ? 'on' : 'off'}` };
    }
    case 'tuples_only':
    case 't': {
      next.tuplesOnly = val === undefined ? !render.tuplesOnly : isOn(val);
      return { render: next, message: `tuples only: ${next.tuplesOnly ? 'on' : 'off'}` };
    }
    default:
      throw new Error(`unknown \\pset option: ${key}`);
  }
}

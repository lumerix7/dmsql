/**
 * 脚本条件流程控制 \if / \elif / \else / \endif (对齐 psql)
 *
 * 两路通用 (runner 非交互 / shell REPL) : 维护一个条件栈, 决定当前行是否执行.
 * 非活动分支里 SQL 与其它元命令都跳过, 但 \if/\elif/\else/\endif 仍需处理以跟踪嵌套.
 * 表达式按布尔解析 (插值由调用方在 evalCond 里做) ; 死分支不求值表达式 (避免对未取分支报错) .
 */

/** 是否为条件流程元命令 */
export function isConditional(line: string): boolean {
  return /^\\(if|elif|else|endif)\b/.test(line.trimStart());
}

interface Frame {
  /** 本 \if 块中是否已有分支被选中 (供 \elif/\else 判断) */
  taken: boolean;
  /** 当前分支是否活动 (已计入父级活动状态) */
  active: boolean;
  /** 进入本 \if 时父级是否活动 */
  parentActive: boolean;
  /** 是否已见到 \else (再见 \elif/\else 即报错) */
  elseSeen: boolean;
}

export class CondStack {
  private stack: Frame[] = [];

  /** 当前是否应执行普通行 (SQL / 非条件元命令) */
  executing(): boolean {
    return this.stack.length === 0 || this.stack[this.stack.length - 1].active;
  }

  /** 尚未闭合的 \if 层数 (脚本结束时应为 0) */
  get openDepth(): number {
    return this.stack.length;
  }

  /**
   * 处理一条条件元命令. evalCond 仅在需要 (父级活动且分支尚未取定) 时调用,
   * 用于把表达式 (插值后) 解析为布尔; 死分支不调用以免报错.
   */
  handle(line: string, evalCond: (expr: string) => boolean): void {
    const m = line.trim().match(/^\\(if|elif|else|endif)\b\s*([\s\S]*)$/);
    if (!m) return;
    const cmd = m[1];
    const expr = (m[2] ?? '').trim();

    if (cmd === 'if') {
      const parentActive = this.executing();
      const cond = parentActive ? evalCond(expr) : false;
      this.stack.push({ taken: cond, active: cond, parentActive, elseSeen: false });
      return;
    }

    const top = this.stack[this.stack.length - 1];
    if (!top) throw new Error(`\\${cmd} without matching \\if`);

    if (cmd === 'elif') {
      if (top.elseSeen) throw new Error('\\elif after \\else');
      if (top.taken) {
        top.active = false; // 已有分支取定, 后续 elif 一律不活动
      } else {
        const cond = top.parentActive ? evalCond(expr) : false;
        top.active = cond;
        top.taken = cond;
      }
      return;
    }

    if (cmd === 'else') {
      if (top.elseSeen) throw new Error('\\else after \\else');
      top.elseSeen = true;
      top.active = top.parentActive && !top.taken;
      top.taken = true;
      return;
    }

    // endif
    this.stack.pop();
  }
}

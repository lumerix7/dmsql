/**
 * 分页器 - 将输出管道到 $PAGER（默认 less -FSRX），对齐 psql
 *
 * 仅当 stdout 为 TTY 且未写文件、未禁用时启用。less -F 在内容不足一屏时自动直出。
 */

import { spawn, type ChildProcess } from 'child_process';

export interface Pager {
  stream: NodeJS.WritableStream;
  /** 关闭输入并等待分页器退出 */
  done(): Promise<void>;
}

/**
 * 创建分页器；不适用时返回 null（调用方退回到原始输出流）。
 */
export function createPager(enabled: boolean, hasOutFile: boolean): Pager | null {
  if (!enabled || hasOutFile || !process.stdout.isTTY) {
    return null;
  }

  const pagerEnv = process.env.PAGER && process.env.PAGER.trim();
  const cmdline = pagerEnv || 'less -FSRX';
  const [cmd, ...args] = cmdline.split(/\s+/);

  let child: ChildProcess;
  try {
    child = spawn(cmd, args, { stdio: ['pipe', 'inherit', 'inherit'] });
  } catch {
    return null;
  }

  const stdin = child.stdin;
  if (!stdin) return null;

  // 用户提前退出分页器会产生 EPIPE，忽略之
  stdin.on('error', () => {});

  return {
    stream: stdin,
    done: () =>
      new Promise<void>((resolve) => {
        child.on('close', () => resolve());
        child.on('error', () => resolve());
        stdin.end();
      }),
  };
}

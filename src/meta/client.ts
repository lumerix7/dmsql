/**
 * 客户端侧元命令 (不发数据库) : \! \cd \echo \qecho
 *
 * 这些命令在非交互 (runner) 与 REPL (shell) 两路通用, 故抽到此处.
 * - \! [cmd]   执行 shell 命令 (无参时开交互子 shell)
 * - \cd [dir]  改变工作目录 (无参回 HOME)
 * - \echo ...  输出到 stdout (始终)
 * - \qecho ... 输出到"查询输出流" (受 \o 重定向影响)
 */

import os from 'os';
import { spawnSync } from 'child_process';
import { interpolate, type VarStore } from '../core/vars';

/** 是否为客户端命令 (\! \cd \echo \qecho)  */
export function isClientCommand(line: string): boolean {
  const t = line.trimStart();
  return t.startsWith('\\!') || /^\\(cd|echo|qecho)\b/.test(t);
}

/**
 * 执行客户端命令. 命中返回 true; 非客户端命令返回 false (交回上层分派) .
 * queryOut 为"查询输出流" (\qecho 写它, 受 \o 影响) ; vars 用于 \echo/\qecho 的 :var 插值.
 */
export function runClientCommand(
  line: string,
  queryOut: NodeJS.WritableStream,
  vars?: VarStore
): boolean {
  const t = line.trim();

  // \! [cmd] -- 注意 \! 后可紧跟命令 (无空格)
  if (t.startsWith('\\!')) {
    runShell(t.slice(2).trim());
    return true;
  }

  const m = t.match(/^\\(cd|echo|qecho)\b\s*([\s\S]*)$/);
  if (!m) return false;
  const cmd = m[1];
  const rest = vars ? interpolate(m[2], vars) : m[2];

  if (cmd === 'cd') {
    process.chdir(rest.trim() || os.homedir());
    return true;
  }
  if (cmd === 'echo') {
    process.stdout.write(rest + '\n');
    return true;
  }
  // qecho
  queryOut.write(rest + '\n');
  return true;
}

/** 执行 shell 命令; 无命令时开交互子 shell (对齐 psql \!)  */
function runShell(cmd: string): void {
  if (cmd) {
    spawnSync(cmd, { shell: true, stdio: 'inherit' });
  } else {
    const shell = process.env.SHELL || '/bin/sh';
    spawnSync(shell, { stdio: 'inherit' });
  }
}

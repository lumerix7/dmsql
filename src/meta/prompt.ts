/**
 * \prompt [text] name -- 交互式读一行存入变量 (对齐 psql)
 *
 * 解析两路通用; 读取分两路: runner 从 stdin 读 (readStdinLine) , REPL 用 rl.question.
 */

import { isValidVarName } from '../core/vars';

export function isPromptCommand(line: string): boolean {
  return /^\s*\\prompt\b/.test(line);
}

/**
 * 解析 \prompt 参数为 { text?, name }.
 * - \prompt 'Enter name: ' x   引号内为提示文本, 其后为变量名
 * - \prompt msg x              末 token 为变量名, 其余为提示文本
 * - \prompt x                  仅变量名, 无提示文本
 */
export function parsePrompt(input: string): { text?: string; name: string } {
  const body = input.trim().replace(/^\\/, '');
  const sp = body.search(/\s/);
  const after = sp === -1 ? '' : body.slice(sp).trimStart();
  if (!after) throw new Error('\\prompt requires a variable name');

  let text: string | undefined;
  let name: string;
  if (after[0] === "'" || after[0] === '"') {
    const q = after[0];
    const end = after.indexOf(q, 1);
    if (end === -1) throw new Error('\\prompt: unterminated quoted prompt text');
    text = after.slice(1, end);
    name = after.slice(end + 1).trim();
  } else {
    const tokens = after.split(/\s+/);
    name = tokens.pop() ?? '';
    text = tokens.length ? tokens.join(' ') : undefined;
  }

  if (!name) throw new Error('\\prompt requires a variable name');
  if (!isValidVarName(name)) throw new Error(`invalid variable name: ${name}`);
  return { text, name };
}

// 跨多次 \prompt 的 stdin 行缓冲: 管道常一次推多行, 取一行后剩余留待下次 (顺序读, 无并发)
let stdinLeftover = '';

/**
 * runner 非交互: 从 stdin 读一行 (提示写 stderr, 避免污染 stdout/-o) .
 * 直接累积 data 到首个换行, 不用 readline (避免在已被 touch 的 stdin 上的空行竞态) ;
 * 读完即 pause, 多读出的部分存 leftover 留给后续 \prompt.
 */
export function readStdinLine(promptText?: string): Promise<string> {
  if (promptText) process.stderr.write(promptText);
  const ready = takeBufferedLine();
  if (ready !== null) return Promise.resolve(ready);

  const stdin = process.stdin;
  // stdin 已 EOF (例如 SQL 本身经管道喂入, 已被读完) : 不会再有 data/end, 立即返回避免挂死
  if ((stdin as unknown as { readableEnded: boolean }).readableEnded) return Promise.resolve('');
  return new Promise((resolve) => {
    let done = false;
    const onData = (chunk: Buffer | string): void => {
      stdinLeftover += chunk.toString();
      const line = takeBufferedLine();
      if (line !== null) finish(line);
    };
    const onEnd = (): void => {
      const line = stdinLeftover;
      stdinLeftover = '';
      finish(line.replace(/\r$/, ''));
    };
    function finish(line: string): void {
      if (done) return;
      done = true;
      stdin.removeListener('data', onData);
      stdin.removeListener('end', onEnd);
      stdin.pause();
      resolve(line);
    }
    stdin.on('data', onData);
    stdin.on('end', onEnd);
    stdin.resume();
  });
}

/** 从 leftover 切出一整行 (含换行) ; 不足一行返回 null */
function takeBufferedLine(): string | null {
  const nl = stdinLeftover.indexOf('\n');
  if (nl < 0) return null;
  const line = stdinLeftover.slice(0, nl);
  stdinLeftover = stdinLeftover.slice(nl + 1);
  return line.replace(/\r$/, '');
}

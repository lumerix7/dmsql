/**
 * 输出字节编码 (对齐 psql \encoding, 但语义不同) .
 *
 * psql 切的是"客户端传输编码 client_encoding", 由服务器转换字节流; dmsql 用 dmdb 驱动,
 * 数据到手已是 JS string (Unicode) , 这里切的是"写到 stdout/stderr 的字节编码" --
 * 默认 utf8 (Node 默认, 适配 Linux/mac/现代终端) ; Windows 老 cmd (GBK/CP936) 可用
 * DMSQL_ENCODING=gb18030 或 \encoding gb18030 切换 (gb18030 是 GBK 超集, 覆盖全 Unicode 不丢字).
 *
 * 实现: 收口到 process.stdout/stderr.write 一处拦截 (非 utf8 时把 string 先转 Buffer) ,
 * 不必改散落各处的 write 调用. Node 内置无 GBK 编码, 故用 iconv-lite.
 */

import iconv from 'iconv-lite';

export const DEFAULT_OUTPUT_ENCODING = 'utf8';

let outputEncoding = DEFAULT_OUTPUT_ENCODING;

export function isEncodingCommand(line: string): boolean {
  return /^\s*\\encoding\b/.test(line);
}

/** 解析 \encoding [name]: 返回编码名, 无参返回 undefined */
export function parseEncodingArg(input: string): string | undefined {
  const m = input.trim().match(/^\\encoding\b\s*([\s\S]*)$/i);
  const a = m ? m[1].trim() : '';
  return a || undefined;
}

export function getOutputEncoding(): string {
  return outputEncoding;
}

/** 规范化并校验编码名后设为输出编码; utf8/utf-8/unicode 归一为 utf8 (Node 直写) */
export function setOutputEncoding(name: string): void {
  const n = name.trim().toLowerCase();
  if (n === 'utf8' || n === 'utf-8' || n === 'unicode') {
    outputEncoding = 'utf8';
    return;
  }
  if (!iconv.encodingExists(n)) {
    throw new Error(`unsupported output encoding: ${name}`);
  }
  outputEncoding = n;
}

export function resetOutputEncoding(): void {
  outputEncoding = DEFAULT_OUTPUT_ENCODING;
}

/** 按当前输出编码把字符串转字节; utf8 原样返回 (Node 默认即 utf8) . 供文件/管道等显式编码用. */
export function encodeOut(s: string): string | Buffer {
  return outputEncoding === 'utf8' ? s : iconv.encode(s, outputEncoding);
}

/**
 * 按当前编码把输入字节 (脚本文件 / stdin 管道 / \i include) 解码为 string.
 * 与输出同一编码 (终端/客户端编码对称) ; utf8 走 Node 默认. 仅用于非交互输入;
 * REPL 交互输入受 Node readline 限制 (硬编码 utf8 + 需 TTY) , 不走此路.
 */
export function decodeIn(buf: Buffer): string {
  return outputEncoding === 'utf8' ? buf.toString('utf8') : iconv.decode(buf, outputEncoding);
}

let hooked = false;

/**
 * 拦截 process.stdout/stderr.write: 输出编码非 utf8 时把写入的 string 先转成目标编码 Buffer
 * (Buffer 是裸字节, 不再被 Node 当 utf8) . 一处收口覆盖查询结果与状态消息; Buffer 入参原样放行
 * (二进制) ; ANSI 颜色码是 ASCII, 各编码兼容. 幂等.
 */
export function installOutputEncodingHook(): void {
  if (hooked) return;
  hooked = true;
  for (const stream of [process.stdout, process.stderr]) {
    const orig = stream.write.bind(stream) as (chunk: unknown, ...rest: unknown[]) => boolean;
    (stream as unknown as { write: unknown }).write = (chunk: unknown, ...rest: unknown[]): boolean => {
      if (typeof chunk === 'string' && outputEncoding !== 'utf8') {
        // rest 可能是 (cb) 或 (encoding, cb) : 丢弃 encoding, 保留 callback
        const cb = typeof rest[0] === 'function' ? rest[0] : rest[1];
        return orig(iconv.encode(chunk, outputEncoding), cb);
      }
      return orig(chunk, ...rest);
    };
  }
}

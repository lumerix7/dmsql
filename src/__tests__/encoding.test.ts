import { describe, it, expect, afterEach } from 'vitest';
import {
  isEncodingCommand,
  parseEncodingArg,
  getOutputEncoding,
  setOutputEncoding,
  resetOutputEncoding,
  encodeOut,
  DEFAULT_OUTPUT_ENCODING,
} from '../core/encoding';

describe('core/encoding (\\encoding 输出字节编码)', () => {
  afterEach(() => resetOutputEncoding()); // 复位到默认, 避免污染其它用例

  it('isEncodingCommand / parseEncodingArg', () => {
    expect(isEncodingCommand('\\encoding')).toBe(true);
    expect(isEncodingCommand('\\encoding gb18030')).toBe(true);
    expect(isEncodingCommand('\\enc')).toBe(false);
    expect(parseEncodingArg('\\encoding')).toBeUndefined();
    expect(parseEncodingArg('\\encoding gb18030')).toBe('gb18030');
    expect(parseEncodingArg('  \\encoding  GB18030 ')).toBe('GB18030');
  });

  it('默认 utf8 (现代终端) ; 切 gb18030; utf-8/unicode 归一; 非法报错', () => {
    expect(getOutputEncoding()).toBe(DEFAULT_OUTPUT_ENCODING);
    expect(DEFAULT_OUTPUT_ENCODING).toBe('utf8');
    setOutputEncoding('gb18030');
    expect(getOutputEncoding()).toBe('gb18030');
    setOutputEncoding('UTF-8');
    expect(getOutputEncoding()).toBe('utf8');
    setOutputEncoding('unicode');
    expect(getOutputEncoding()).toBe('utf8');
    expect(() => setOutputEncoding('no-such-enc-xyz')).toThrow(/unsupported/);
  });

  it('encodeOut: utf8 原样 string; gb18030 返回正确字节 Buffer', () => {
    setOutputEncoding('utf8');
    expect(encodeOut('你好')).toBe('你好'); // utf8 直返 string (Node 默认即 utf8)
    setOutputEncoding('gb18030');
    const buf = encodeOut('你');
    expect(Buffer.isBuffer(buf)).toBe(true);
    expect(Array.from(buf as Buffer)).toEqual([0xc4, 0xe3]); // '你' 的 gb18030 字节 (兼容 GBK)
  });

  it('encodeOut: 纯 ASCII 在 gb18030 下字节与 utf8 相同 (兼容)', () => {
    setOutputEncoding('gb18030');
    const buf = encodeOut('abc 123');
    expect(Buffer.from(buf as Buffer).toString('latin1')).toBe('abc 123');
  });
});

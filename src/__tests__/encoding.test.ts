import { describe, it, expect, afterEach } from 'vitest';
import {
  isEncodingCommand,
  parseEncodingArg,
  getOutputEncoding,
  setOutputEncoding,
  resetOutputEncoding,
  encodeOut,
} from '../core/encoding';

describe('core/encoding (\\encoding 输出字节编码)', () => {
  afterEach(() => resetOutputEncoding()); // 复位全局状态, 避免污染其它用例

  it('isEncodingCommand / parseEncodingArg', () => {
    expect(isEncodingCommand('\\encoding')).toBe(true);
    expect(isEncodingCommand('\\encoding gb18030')).toBe(true);
    expect(isEncodingCommand('\\enc')).toBe(false);
    expect(parseEncodingArg('\\encoding')).toBeUndefined();
    expect(parseEncodingArg('\\encoding gb18030')).toBe('gb18030');
    expect(parseEncodingArg('  \\encoding  UTF-8 ')).toBe('UTF-8');
  });

  it('默认 gb18030; 可切 utf-8/unicode; 非法报错', () => {
    expect(getOutputEncoding()).toBe('gb18030');
    setOutputEncoding('GB18030');
    expect(getOutputEncoding()).toBe('gb18030');
    setOutputEncoding('UTF-8');
    expect(getOutputEncoding()).toBe('utf8');
    setOutputEncoding('unicode');
    expect(getOutputEncoding()).toBe('utf8');
    expect(() => setOutputEncoding('no-such-enc-xyz')).toThrow(/unsupported/);
  });

  it('encodeOut: 默认 gb18030 返回字节 Buffer; utf8 原样 string', () => {
    const buf = encodeOut('你');
    expect(Buffer.isBuffer(buf)).toBe(true);
    expect(Array.from(buf as Buffer)).toEqual([0xc4, 0xe3]);
    setOutputEncoding('utf8');
    expect(encodeOut('你好')).toBe('你好');
  });

  it('gbk 兼容编码仍可用', () => {
    setOutputEncoding('gbk');
    const buf = encodeOut('你');
    expect(Buffer.isBuffer(buf)).toBe(true);
    expect(Array.from(buf as Buffer)).toEqual([0xc4, 0xe3]);
  });
});

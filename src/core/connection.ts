/**
 * 连接管理 - 封装 dmdb 建连
 *
 * M1: 单连接 (按解析后的参数建连) . 连接池 / 命名连接复用在后续阶段扩展.
 */

import dmdb from 'dmdb';
import type { ConnectionParams } from './types';
import { mapError } from './error-mapper';

export class Connection {
  private conn: dmdb.Connection | null = null;

  constructor(private readonly params: ConnectionParams) {}

  /**
   * 建立连接, 并在指定 schema 时切到该 schema.
   *
   * DM 是 schema 级 (类 Oracle) , 没有 psql 那种独立的"库", 故只有一个 schema 概念
   *  (--schema / -d 兼容别名 / 位置参数 / DMSCHEMA 都归并到 params.schema) .
   * dmdb 的 connectString 仅支持 host:port 或服务名, 不支持 host:port/database
   *  (该写法会被静默忽略) , 故 schema 既作为登录连接属性, 又在连接后显式
   * SET SCHEMA "<name>": 后者会在 schema 不存在时报错 (避免静默落到默认 schema) .
   */
  async open(): Promise<void> {
    const dsn = buildDSN(this.params);
    try {
      this.conn = await dmdb.getConnection({
        connectString: dsn,
        user: this.params.user,
        password: this.params.password ?? '',
        ...(this.params.schema ? { schema: this.params.schema } : {}),
      });
    } catch (error) {
      throw mapError(error, '');
    }

    if (this.params.schema) {
      // DM 支持 SET SCHEMA "<name>", 名称带引号避免大小写/关键字问题
      await this.raw().execute(`SET SCHEMA "${this.params.schema}"`);
    }
  }

  /** 获取底层 dmdb 连接 */
  raw(): dmdb.Connection {
    if (!this.conn) {
      throw new Error('connection not established');
    }
    return this.conn;
  }

  async close(): Promise<void> {
    if (this.conn) {
      try {
        await this.conn.close();
      } catch {
        // 忽略关闭错误
      }
      this.conn = null;
    }
  }
}

/**
 * 构建 DSN: host:port.
 * dmdb 的 connectString 仅支持 host:port 或服务名；host:port/database 会被静默忽略,
 * 故 schema 改走 dmdb 的 schema 连接属性 + SET SCHEMA (见 open()) , 不拼进 DSN.
 */
export function buildDSN(params: ConnectionParams): string {
  return `${params.host}:${params.port}`;
}

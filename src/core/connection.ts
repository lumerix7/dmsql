/**
 * 连接管理 - 封装 dmdb 建连
 *
 * M1：单连接（按解析后的参数建连）。连接池 / 命名连接复用在后续阶段扩展。
 */

import dmdb from 'dmdb';
import type { ConnectionParams } from './types';
import { mapError } from './error-mapper';

export class Connection {
  private conn: dmdb.Connection | null = null;

  constructor(private readonly params: ConnectionParams) {}

  /** 建立连接，并在指定 schema 时执行 SET SCHEMA */
  async open(): Promise<void> {
    const dsn = buildDSN(this.params);
    try {
      this.conn = await dmdb.getConnection({
        connectString: dsn,
        user: this.params.user,
        password: this.params.password ?? '',
      });
    } catch (error) {
      throw mapError(error, '');
    }

    if (this.params.schema) {
      // DM 支持 SET SCHEMA "<name>"，名称带引号避免大小写/关键字问题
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
 * 构建 DSN：host:port[/database]
 */
export function buildDSN(params: ConnectionParams): string {
  let dsn = `${params.host}:${params.port}`;
  if (params.database) {
    dsn += `/${params.database}`;
  }
  return dsn;
}

/**
 * \c 切换连接的决策 (纯函数, 便于测试) ; 副作用 (建连 / SET SCHEMA / 解析密码) 留在 shell.ts.
 *
 * \c [target [user [host [port]]]] (对齐 psql, DM 化; 不认 service -- 切 service 用 \cservice):
 *  - 无参 → info (显示当前连接信息)
 *  - 用户/主机/端口都不变 → schema (当前连接上 SET SCHEMA, 不重连)
 *  - 改了用户/主机/端口 → reconnect (用新参数重连) ; `-` 保留当前字段
 */

import type { ConnectionParams } from '../core/types';

export type ConnectPlan =
  | { mode: 'info' }
  | { mode: 'schema'; schema?: string }
  | { mode: 'reconnect'; params: ConnectionParams };

/** 规范化标识符: 带双引号取内层 (大小写敏感) , 否则按 DM 默认大写 (无引号标识符) */
export function normIdent(s: string): string {
  const m = s.match(/^"(.*)"$/);
  return m ? m[1] : s.toUpperCase();
}

export function planConnect(args: string, current: ConnectionParams): ConnectPlan {
  const parts = args.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return { mode: 'info' };

  const keep = (v: string | undefined, cur: string): string =>
    v === undefined || v === '-' ? cur : v;
  const schema = parts[0] === '-' ? current.schema : normIdent(parts[0]);
  const user = keep(parts[1], current.user);
  const host = keep(parts[2], current.host);
  const port = parts[3] && parts[3] !== '-' ? Number(parts[3]) : current.port;

  // 用户/主机/端口都没变 → 仅切 schema (当前连接 SET SCHEMA, 不重连)
  if (user === current.user && host === current.host && port === current.port) {
    return { mode: 'schema', schema };
  }
  return { mode: 'reconnect', params: { host, port, user, ...(schema ? { schema } : {}) } };
}

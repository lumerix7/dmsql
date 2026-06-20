/**
 * ~/.dmpass 密码文件 (仿 psql 的 .pgpass, 按 DM 调整字段)
 *
 * 格式: 每行 host:port:user:password, 字段支持 * (通配) ,
 * 反斜杠转义 \: 与 \\, # 开头为注释. 可用 DMPASSFILE 覆盖路径.
 * 比 psql .pgpass 少一段: psql 是 host:port:database:user:password, 而 DM 无独立
 * database, 且密码按用户认证、与 schema 无关, 故去掉 database/schema 段.
 * 出于安全, 若文件对 group/other 可访问则忽略 (与 psql 一致) .
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import type { ConnectionParams } from '../core/types';

export function dmpassPath(): string {
  return process.env.DMPASSFILE || path.join(os.homedir(), '.dmpass');
}

export interface DmpassResult {
  password?: string;
  warning?: string;
}

export function lookupDmpass(params: ConnectionParams): DmpassResult {
  const file = dmpassPath();
  let content: string;
  let mode: number;
  try {
    const stat = fs.statSync(file);
    mode = stat.mode;
    content = fs.readFileSync(file, 'utf8');
  } catch {
    return {};
  }

  if (process.platform !== 'win32' && (mode & 0o077) !== 0) {
    return {
      warning: `WARNING: password file ${file} has group/world access; ignored (chmod 600 to use it).`,
    };
  }

  return { password: matchDmpass(content, params) };
}

/** 在 .dmpass 内容中查找匹配项的密码 (纯函数, 便于测试)  */
export function matchDmpass(content: string, params: ConnectionParams): string | undefined {
  for (const raw of content.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const f = parseDmpassLine(line);
    if (f.length < 4) continue;
    const [h, p, u, pw] = f;
    if (
      matchField(h, params.host) &&
      matchField(p, String(params.port)) &&
      matchField(u, params.user)
    ) {
      return pw;
    }
  }
  return undefined;
}

function matchField(pattern: string, value: string | undefined): boolean {
  if (pattern === '*') return true;
  if (value === undefined) return false;
  return pattern === value;
}

/** 按 : 分割, 处理 \: 与 \\ 转义 */
export function parseDmpassLine(line: string): string[] {
  const fields: string[] = [];
  let cur = '';
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '\\' && i + 1 < line.length) {
      cur += line[i + 1];
      i++;
    } else if (c === ':') {
      fields.push(cur);
      cur = '';
    } else {
      cur += c;
    }
  }
  fields.push(cur);
  return fields;
}

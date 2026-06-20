/**
 * ~/.dmpass 密码文件（对齐 psql 的 .pgpass）
 *
 * 格式：每行 host:port:schema:user:password，字段支持 *（通配），
 * 反斜杠转义 \: 与 \\，# 开头为注释。可用 DMPASSFILE 覆盖路径。
 * 第三段对齐 psql .pgpass 的 database 位，但 DM 无独立 database，此处即 schema。
 * 出于安全，若文件对 group/other 可访问则忽略（与 psql 一致）。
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

/** 在 .dmpass 内容中查找匹配项的密码（纯函数，便于测试） */
export function matchDmpass(content: string, params: ConnectionParams): string | undefined {
  for (const raw of content.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const f = parseDmpassLine(line);
    if (f.length < 5) continue;
    const [h, p, d, u, pw] = f;
    if (
      matchField(h, params.host) &&
      matchField(p, String(params.port)) &&
      matchField(d, params.schema) &&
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

/** 按 : 分割，处理 \: 与 \\ 转义 */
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

/**
 * 配置管理 - 合并 配置文件 + 环境变量 + CLI flag
 *
 * 优先级 (高 → 低) : CLI flag > 命名 service(-C) > 环境变量(DM*) > 配置文件 defaultService
 *
 * 全局配置文件 (~/.config/dmsql/config.{yaml,yml,json}, 对齐 libpq pg_service.conf) 结构:
 *   {
 *     "defaultService": "local",
 *     "services": {
 *       "local": { "host": "127.0.0.1", "port": 5236, "user": "SYSDBA", "password": "...", "schema": "..." }
 *     }
 *   }
 *
 * DM 无独立 database 概念, 配置只用 schema (无 dbname 字段) .
 */

import os from 'os';
import path from 'path';
import { readFileSync } from 'fs';
import { parse as parseYaml } from 'yaml';
import type { ConnectionParams } from '../core/types';

interface Service {
  host?: string;
  port?: number;
  user?: string;
  password?: string;
  schema?: string;
}

interface HistoryConfig {
  size?: number;
}

interface FileConfig {
  defaultService?: string;
  services?: Record<string, Service>;
  history?: HistoryConfig;
}

/** 来自 CLI 全局 flag 的连接相关字段 */
export interface ConnectionFlags {
  host?: string;
  port?: number;
  user?: string;
  schema?: string;
  service?: string; // 命名 service (-C)
}

const DEFAULTS = {
  host: '127.0.0.1',
  port: 5236,
  user: 'SYSDBA',
};

export class ConfigManager {
  private fileConfig: FileConfig = {};

  /**
   * 加载全局配置: $XDG_CONFIG_HOME/dmsql/config.{yaml,yml,json} (优先 YAML) .
   * 不做项目级向上查找 (对齐 psql: 连接 services 只走全局 pg_service.conf 一处) .
   * `.dmsqlrc` 留给将来的启动脚本 (对齐 .psqlrc) , 不在此处处理.
   */
  async load(): Promise<void> {
    for (const file of globalConfigCandidates()) {
      try {
        const raw = readFileSync(file, 'utf8');
        const parsed = file.endsWith('.json') ? JSON.parse(raw) : parseYaml(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          this.fileConfig = parsed as FileConfig;
          return;
        }
      } catch {
        // 文件不存在或解析失败 → 尝试下一个候选
      }
    }
    this.fileConfig = {};
  }

  /** 配置文件中定义的 service 名列表 */
  serviceNames(): string[] {
    return Object.keys(this.fileConfig.services ?? {});
  }

  /** 配置文件里的 defaultService 名 (不带 -C 时使用) ; 未设则 undefined */
  defaultServiceName(): string | undefined {
    return this.fileConfig.defaultService;
  }

  /**
   * 配置文件 history.size (非负整数有效; `0` = 不留历史) .
   * 缺省 / 非法 (负/小数/非数) → undefined, 交由 REPL 回退默认 500 (对齐 psql HISTSIZE) .
   */
  historySize(): number | undefined {
    const n = this.fileConfig.history?.size;
    return typeof n === 'number' && Number.isInteger(n) && n >= 0 ? n : undefined;
  }

  /**
   * 按优先级解析出最终连接参数.
   */
  resolveConnection(flags: ConnectionFlags): ConnectionParams {
    const env = readEnv();

    // 命名 service: flag -C 指定, 或配置文件 defaultService
    const serviceName = flags.service ?? this.fileConfig.defaultService;
    const svc: Service =
      (serviceName && this.fileConfig.services?.[serviceName]) || {};

    if (flags.service && !this.fileConfig.services?.[flags.service]) {
      throw new Error(`service "${flags.service}" not found`);
    }

    const host = flags.host ?? svc.host ?? env.host ?? DEFAULTS.host;
    const port = flags.port ?? svc.port ?? env.port ?? DEFAULTS.port;
    const user = flags.user ?? svc.user ?? env.user ?? DEFAULTS.user;
    // 密码: 未解析到时保持 undefined, 交由 CLI 决定是否提示输入 (对齐 psql)
    const password = svc.password ?? env.password;
    const schema = flags.schema ?? svc.schema ?? env.schema;

    return { host, port, user, password, schema };
  }
}

/** 全局配置目录: $XDG_CONFIG_HOME/dmsql (回退 ~/.config/dmsql)  */
export function globalConfigDir(): string {
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(base, 'dmsql');
}

/** 全局配置候选文件, 优先 YAML */
export function globalConfigCandidates(): string[] {
  const dir = globalConfigDir();
  return ['config.yaml', 'config.yml', 'config.json'].map((f) => path.join(dir, f));
}

/** 读取 DM* 环境变量 */
function readEnv(): Service {
  const portRaw = process.env.DMPORT;
  const port = portRaw ? Number(portRaw) : undefined;
  return {
    host: process.env.DMHOST,
    port: port && !Number.isNaN(port) ? port : undefined,
    user: process.env.DMUSER,
    password: process.env.DMPASSWORD,
    // DMSCHEMA 为正名; DMDATABASE 作为 psql 习惯的兼容回退 (DM 无独立 database, 归并到 schema)
    schema: process.env.DMSCHEMA ?? process.env.DMDATABASE,
  };
}

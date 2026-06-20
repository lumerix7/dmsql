/**
 * 配置管理 - 合并 配置文件 + 环境变量 + CLI flag
 *
 * 优先级（高 → 低）：CLI flag > 命名 service(-C) > 环境变量(DM*) > 配置文件 defaultService
 *
 * 配置文件（cosmiconfig，模块名 dm；对齐 libpq 命名）结构：
 *   {
 *     "defaultService": "local",
 *     "services": {
 *       "local": { "host": "127.0.0.1", "port": 5236, "user": "SYSDBA", "password": "...", "dbname": "...", "schema": "..." }
 *     }
 *   }
 */

import os from 'os';
import path from 'path';
import { cosmiconfig } from 'cosmiconfig';
import type { ConnectionParams } from '../core/types';

interface Service {
  host?: string;
  port?: number;
  user?: string;
  password?: string;
  dbname?: string;
  schema?: string;
}

interface FileConfig {
  defaultService?: string;
  services?: Record<string, Service>;
}

/** 来自 CLI 全局 flag 的连接相关字段 */
export interface ConnectionFlags {
  host?: string;
  port?: number;
  user?: string;
  dbname?: string;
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
   * 加载配置：优先项目级（cosmiconfig 从 cwd 向上找 .dmrc / dm.config.*），
   * 找不到时回退全局 $XDG_CONFIG_HOME/dmsql/config.{yaml,yml,json}（优先 YAML）。
   */
  async load(): Promise<void> {
    const explorer = cosmiconfig('dm');
    const found = await explorer.search();
    if (found?.config) {
      this.fileConfig = found.config as FileConfig;
      return;
    }
    // 全局回退：cosmiconfig.load 按扩展名解析（yaml/json 均支持），逐个尝试
    for (const file of globalConfigCandidates()) {
      try {
        const r = await explorer.load(file);
        if (r?.config) {
          this.fileConfig = r.config as FileConfig;
          return;
        }
      } catch {
        // 文件不存在或解析失败 → 尝试下一个
      }
    }
    this.fileConfig = {};
  }

  /** 配置文件中定义的 service 名列表 */
  serviceNames(): string[] {
    return Object.keys(this.fileConfig.services ?? {});
  }

  /**
   * 按优先级解析出最终连接参数。
   */
  resolveConnection(flags: ConnectionFlags): ConnectionParams {
    const env = readEnv();

    // 命名 service：flag -C 指定，或配置文件 defaultService
    const serviceName = flags.service ?? this.fileConfig.defaultService;
    const svc: Service =
      (serviceName && this.fileConfig.services?.[serviceName]) || {};

    if (flags.service && !this.fileConfig.services?.[flags.service]) {
      throw new Error(`service "${flags.service}" not found`);
    }

    const host = flags.host ?? svc.host ?? env.host ?? DEFAULTS.host;
    const port = flags.port ?? svc.port ?? env.port ?? DEFAULTS.port;
    const user = flags.user ?? svc.user ?? env.user ?? DEFAULTS.user;
    // 密码：未解析到时保持 undefined，交由 CLI 决定是否提示输入（对齐 psql）
    const password = svc.password ?? env.password;
    const database = flags.dbname ?? svc.dbname ?? env.dbname;
    const schema = flags.schema ?? svc.schema ?? env.schema;

    return { host, port, user, password, database, schema };
  }
}

/** 全局配置目录：$XDG_CONFIG_HOME/dmsql（回退 ~/.config/dmsql） */
export function globalConfigDir(): string {
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(base, 'dmsql');
}

/** 全局配置候选文件，优先 YAML */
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
    dbname: process.env.DMDATABASE,
    schema: process.env.DMSCHEMA,
  };
}

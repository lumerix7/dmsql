/**
 * ConfigManager.dumpDefaults: 全局 dump: 与 service.dump: 的两级合并.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';
import { ConfigManager } from '../config/config-manager';

const tmpDirs: string[] = [];
const savedXdg = process.env.XDG_CONFIG_HOME;

afterEach(() => {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
  if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = savedXdg;
});

/** 写一个临时 XDG_CONFIG_HOME/dmsql/config.yaml 并加载 */
async function loadConfig(yaml: string): Promise<ConfigManager> {
  const base = mkdtempSync(path.join(os.tmpdir(), 'dmsql-cfg-'));
  tmpDirs.push(base);
  mkdirSync(path.join(base, 'dmsql'), { recursive: true });
  writeFileSync(path.join(base, 'dmsql', 'config.yaml'), yaml);
  process.env.XDG_CONFIG_HOME = base;
  const cfg = new ConfigManager();
  await cfg.load();
  return cfg;
}

describe('ConfigManager.dumpDefaults', () => {
  it('无 dump: 配置 → 空对象', async () => {
    const cfg = await loadConfig('services:\n  example:\n    host: h\n');
    expect(cfg.dumpDefaults()).toEqual({});
    expect(cfg.dumpDefaults('example')).toEqual({});
  });

  it('仅全局 dump: → 所有 service 共用', async () => {
    const cfg = await loadConfig('dump:\n  clean: true\n  owner: false\n  targetSchema: SAMPLE\n');
    expect(cfg.dumpDefaults()).toEqual({ clean: true, owner: false, targetSchema: 'SAMPLE' });
    expect(cfg.dumpDefaults('sample')).toEqual({ clean: true, owner: false, targetSchema: 'SAMPLE' });
  });

  it('service.dump 覆盖全局 (逐键 merge, 新增键并入)', async () => {
    const cfg = await loadConfig(
      [
        'dump:',
        '  clean: true',
        '  ifExists: true',
        'services:',
        '  example:',
        '    host: h',
        '    dump:',
        '      clean: false', // 覆盖全局 true
        '      targetSchema: SAMPLE_BACKUP', // 新增
        '',
      ].join('\n')
    );
    // 全局视角不受 service 影响
    expect(cfg.dumpDefaults()).toEqual({ clean: true, ifExists: true });
    // example: clean 被覆盖为 false, ifExists 沿用全局, targetSchema 来自 service
    expect(cfg.dumpDefaults('example')).toEqual({
      clean: false,
      ifExists: true,
      targetSchema: 'SAMPLE_BACKUP',
    });
  });

  it('未知 service 名 → 只剩全局', async () => {
    const cfg = await loadConfig('dump:\n  ifNotExists: true\n');
    expect(cfg.dumpDefaults('sample')).toEqual({ ifNotExists: true });
  });
});

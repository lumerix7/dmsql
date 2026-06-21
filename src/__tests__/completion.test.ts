import { describe, it, expect } from 'vitest';
import { generateCompletion, type OptSpec } from '../shell-completion';

const specs: OptSpec[] = [
  { long: '--host', short: '-h', value: 'plain' },
  { long: '--service', value: 'service' },
  { long: '--file', short: '-f', value: 'file' },
  { long: '--output', short: '-o', value: 'file' },
  { long: '--pset', short: '-P', value: 'pset' },
  { long: '--completion', value: 'choice', choices: ['bash'] },
  { long: '--csv' }, // 布尔 flag, 不取值
  { long: '--help' },
];
const psetKeys = ['format', 'columns', 'border'];

describe('generateCompletion (bash)', () => {
  const script = generateCompletion('bash', specs, psetKeys);

  it('注册 complete 与补全函数', () => {
    expect(script).toContain('complete -F _dmsql_complete dmsql');
    expect(script).toContain('_dmsql_complete()');
  });

  it('全 flag 列表含长短名与布尔 flag', () => {
    expect(script).toContain('--host -h');
    expect(script).toContain('--service');
    expect(script).toContain('--csv');
    expect(script).toContain('--help');
  });

  it('--service 回调 --list-services 取首列', () => {
    expect(script).toContain('--list-services');
    expect(script).toMatch(/awk 'NR>2\{print \$1\}'/);
    // service flag 出现在 case 分支
    expect(script).toMatch(/--service\)/);
  });

  it('文件类 flag 用 compgen -f', () => {
    expect(script).toContain('compgen -f');
    expect(script).toMatch(/-f\|--file\|-o\|--output\)|--file\|-f\|--output\|-o\)/);
  });

  it('-P 补 pset key (带 = 与 nospace)', () => {
    expect(script).toContain('format= columns= border=');
    expect(script).toContain('compopt -o nospace');
  });

  it('choice flag 补其允许取值 (--completion → bash)', () => {
    expect(script).toMatch(/--completion\)\n\s*COMPREPLY=\(\s*\$\(compgen -W "bash" -- "\$cur"\)/);
  });

  it('plain flag 分支返回但不补候选', () => {
    // --host 是 plain: 出现在 case 中 (长短名合并), 紧跟 return 而非 compgen
    expect(script).toMatch(/--host\|-h\)\n\s*return ;;/);
  });

  it('不支持的 shell 抛错', () => {
    expect(() => generateCompletion('zsh', specs, psetKeys)).toThrow(/unsupported shell/);
  });
});

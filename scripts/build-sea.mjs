/**
 * 构建单文件可执行程序 (Node SEA - Single Executable Application)
 *
 * 实验性：在目标平台本机构建。步骤：
 *   1. esbuild 打包（含 dmdb，不外置）→ dist/dmsql-sea.cjs
 *   2. node --experimental-sea-config 生成 blob
 *   3. 复制当前 node 可执行文件
 *   4. postject 注入 blob
 *
 * 用法：npm run package:sea
 * 产物：dist/dmsql（Windows 为 dist/dmsql.exe）
 */

import { build } from 'esbuild';
import { execFileSync } from 'child_process';
import { copyFileSync, chmodSync, existsSync } from 'fs';
import path from 'path';

const isWin = process.platform === 'win32';
const isMac = process.platform === 'darwin';
const OUT = isWin ? 'dist/dmsql.exe' : 'dist/dmsql';
const SENTINEL = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';

function run(cmd, args) {
  console.error(`$ ${cmd} ${args.join(' ')}`);
  execFileSync(cmd, args, { stdio: 'inherit' });
}

// 1. 打包（dmdb 进 bundle）
console.error('[1/4] bundling (dmdb included)...');
await build({
  entryPoints: ['src/cli.ts'],
  bundle: true,
  outfile: 'dist/dmsql-sea.cjs',
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  minify: true,
  external: ['fsevents'],
});

// 2. 生成 SEA blob
console.error('[2/4] generating SEA blob...');
run(process.execPath, ['--experimental-sea-config', 'sea-config.json']);

// 3. 复制 node 可执行文件
console.error('[3/4] copying node binary...');
copyFileSync(process.execPath, OUT);
if (isMac) {
  try { run('codesign', ['--remove-signature', OUT]); } catch { /* optional */ }
}

// 4. postject 注入 blob
console.error('[4/4] injecting blob via postject...');
const postjectArgs = [
  'postject', OUT, 'NODE_SEA_BLOB', 'dist/sea-prep.blob',
  '--sentinel-fuse', SENTINEL,
];
if (isMac) postjectArgs.push('--macho-segment-name', 'NODE_SEA');
run('npx', ['--yes', ...postjectArgs]);

if (!isWin) chmodSync(OUT, 0o755);
if (isMac) { try { run('codesign', ['--sign', '-', OUT]); } catch { /* optional */ } }

console.error(`\nDone: ${path.resolve(OUT)}`);

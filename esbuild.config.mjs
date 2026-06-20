import { build, context } from 'esbuild';
import { rmSync } from 'fs';

const isWatch = process.argv.includes('--watch');

// 清理旧产物，避免发布时夹带 stale 文件（如残留 sourcemap）
rmSync('dist', { recursive: true, force: true });

/** @type {import('esbuild').BuildOptions} */
const buildOptions = {
  entryPoints: ['src/cli.ts'],
  bundle: true,
  outfile: 'dist/cli.js',
  platform: 'node',
  target: 'node18',
  format: 'cjs',
  sourcemap: isWatch,
  minify: !isWatch,
  treeShaking: true,
  // shebang 让构建产物可直接作为 bin 执行
  banner: { js: '#!/usr/bin/env node' },
  // dmdb 是纯 JS 驱动，作为外部运行时依赖随包安装，不进 bundle
  external: ['dmdb', 'fsevents'],
  define: {
    'process.env.NODE_ENV': isWatch ? '"development"' : '"production"',
  },
};

// 注意：日志走 stderr，保持 stdout 干净
// （prepack 构建时 `npm pack` 用 stdout 输出 tarball 文件名，不能被污染）
if (isWatch) {
  const ctx = await context(buildOptions);
  await ctx.watch();
  console.error('Watching for changes...');
} else {
  await build(buildOptions);
  console.error('Build complete!');
}

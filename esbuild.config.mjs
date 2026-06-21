import { build, context } from 'esbuild';
import { rmSync, chmodSync } from 'fs';

const isWatch = process.argv.includes('--watch');

// 清理旧产物, 避免发布时夹带 stale 文件 (如残留 sourcemap)
rmSync('dist', { recursive: true, force: true });

/** @type {import('esbuild').BuildOptions} */
const buildOptions = {
  // 两个 bin 同包共用 core: dmsql (REPL/非交互) 与 dmdump (逻辑导出)
  entryPoints: ['src/cli.ts', 'src/dmdump.ts'],
  bundle: true,
  // 多入口用 outdir (产出 dist/cli.js + dist/dmdump.js) , 对应 package.json bin
  outdir: 'dist',
  platform: 'node',
  target: 'node18',
  format: 'cjs',
  sourcemap: isWatch,
  minify: !isWatch,
  treeShaking: true,
  // shebang 让构建产物可直接作为 bin 执行
  banner: { js: '#!/usr/bin/env node' },
  // dmdb 是纯 JS 驱动, 作为外部运行时依赖随包安装, 不进 bundle
  external: ['dmdb', 'fsevents'],
  define: {
    'process.env.NODE_ENV': isWatch ? '"development"' : '"production"',
  },
};

// 注意: 日志走 stderr, 保持 stdout 干净
//  (prepack 构建时 `npm pack` 用 stdout 输出 tarball 文件名, 不能被污染)
if (isWatch) {
  const ctx = await context(buildOptions);
  await ctx.watch();
  console.error('Watching for changes...');
} else {
  await build(buildOptions);
  // 产物带 shebang 但 esbuild 写出默认 0644; 补 +x 让 bin 可直接执行
  // (npm install 会经 package.json bin 补权限, 但本地 npm link 后重建会丢, 故显式 chmod)
  for (const bin of ['dist/cli.js', 'dist/dmdump.js']) chmodSync(bin, 0o755);
  console.error('Build complete!');
}

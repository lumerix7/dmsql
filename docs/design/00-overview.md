# 总览（Overview）

> 达梦数据库命令行客户端（dmsql）。目标：用法对齐 `psql`。
> 技术栈：TypeScript（Node ≥ 18）+ 官方 `dmdb` 驱动。打包为单文件后全局安装，不软链当前仓库。

本目录可包含多个设计文档，后续持续补充。

- [00-overview.md](00-overview.md) —— 原则、为什么选 TS、分期
- [01-cli-surface.md](01-cli-surface.md) —— CLI flag / 环境变量 / 输出控制（对齐 psql）
- [02-architecture.md](02-architecture.md) —— 模块划分、查询引擎、渲染、错误
- [03-meta-and-catalog.md](03-meta-and-catalog.md) —— 元命令 → DM 数据字典映射
- [04-vdollar-pitfall.md](04-vdollar-pitfall.md) —— `v$version` 查不出来的根因与根治
- [05-roadmap.md](05-roadmap.md) —— 分期落地与现状

## 为什么 TS 可行（前提已验证）

官方 `dmdb` 驱动满足"功能完整"前提：

- **纯 JS 实现**，无原生 `.node`/`.so` → 跨平台零编译，可用 esbuild + SEA/pkg 打成单文件可执行。
- **自带完整 TS 类型**（`index.d.ts`，978 行）。
- 连接池 `createPool` / `getConnection`。
- 大结果集两条路径：`ResultSet.getRows(N)` 游标分批 + `queryStream()` / `toQueryStream()` 流式。
- `result.metaData`：`name / dbType / dbTypeName / precision / scale / nullable` —— 足以渲染 psql 风格表头并实现 `\d`。
- `DBError.errCode` —— 结构化错误映射（含 `v$` 坑提示）。

结论：TS 路线绿灯，无需换语言或 JDBC 桥。

## 设计原则

1. **psql 用法优先**：flag、元命令、环境变量、输出控制尽量与 psql 同名同义。
2. **非交互命令优先实现**：`-c` / `-f` / 管道 stdin 先稳定，REPL 复用同一核心。
3. **单一核心，双前端**：非交互与 REPL 共享 connection / query / render / error / meta 五类核心模块。
4. **`$` 坑根治**：REPL 输入天然免疫 shell 展开；非交互模式做检测与提示。
5. **流式优先**：默认走游标分批，避免一次性把全表读入内存。

## 打包与安装策略

- esbuild 把 `src/cli.ts` 打包成单文件 `dist/cli.js`（CJS，`target: node18`）。
- `dmdb` 作为外部运行时依赖（不进 bundle），随包安装。
- `package.json`：`bin.dmsql = dist/cli.js`，`files = ["dist"]`，`prepack` 触发构建。
- 全局安装走 **完整打包产物**：`npm pack` 生成 tarball 后 `npm i -g <tarball>`，或 `npm i -g .`（复制构建产物）。
  **不使用 `npm link`**（那会软链到当前仓库源码）。

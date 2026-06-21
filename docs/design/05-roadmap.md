# 分期落地 (Roadmap)

## M1 -- 非交互核心 (当前)

打通一条最小可跑链路: 连接 → 执行 → 渲染.

- [x] 项目骨架 (package.json / tsconfig / esbuild, 最新稳定版本依赖, 单文件打包)
- [x] `core/connection.ts`: dmdb 建连, 可选 `SET SCHEMA`
- [x] `core/query-engine.ts`: `query` (游标分批) / `execute` (DML)
- [x] `core/sql-splitter.ts`: 按 `;` 拆分, 跳过引号/注释
- [x] `core/error-mapper.ts`: errCode 映射 + `v$` 提示
- [x] `config/config-manager.ts`: 配置文件 + 环境变量 + flag 合并
- [x] `render/`: aligned 表格 + csv / tsv / json + `-A/-t/-F/-o`
- [x] `cli.ts` + `runner.ts`: `-c` / `-f` / stdin 管道

## M2 -- 元命令 + pager (当前)

- [x] `meta/catalog.ts` + `meta/registry.ts`: `\l \dn \du \dt \dv \di \df \d \d+ \conninfo \? \q`
- [x] runner 行级分离 SQL / 元命令 (`extractItems`) , 惰性建连 (`\? \conninfo` 离线可用)
- [x] pager (`$PAGER`, 默认 `less -FSRX`) , TTY 检测, EPIPE 容错
- [x] `\x` 扩展显示 (`-P expanded=on` / `renderExpanded`) , `-P border=0|1|2`, `-P pager=on|off`
- [x] sql-splitter 识别 PL/SQL 块 (匿名 BEGIN/DECLARE 与 CREATE PROCEDURE/FUNCTION/PACKAGE/TRIGGER/TYPE) , 块内 `;` 不终止, 独占行 `/` 终止 (对齐 DM disql)
- [x] 开关类 `\timing` / `\pset` / `\set` (随 REPL 状态, 已落在 M3, 见下)

## M3 -- REPL (当前)

- [x] `repl/shell.ts`: 多行累积 (`splitWithRemainder`) , 续行提示符 `label-> `
- [x] `repl/completer.ts`: 关键字 + 表名 (字典缓存) + 元命令 + 连接别名补全
- [x] 有状态元命令: `\timing` / `\x` / `\pset` (`repl/pset.ts`) / `\c` 切换连接 / `\i` 脚本 / `\e` 外部编辑器
- [x] `~/.dmsql_history` 历史持久化
- [x] cli: 无输入且 TTY 时进入 REPL
- [x] REPL 内分页 (pager 与 readline 协作: 渲染到临时文件再交 `$PAGER`, 见 `repl/shell.ts`)
- [x] `\set` / `\unset` 变量系统 (`:var` lexer-aware 插值, 见 `core/vars.ts`; M5-a)

## M4 -- 增强 (当前)

- [x] `\copy <table|(query)> to/from <file> [csv|tsv] [header]` (`meta/copy.ts`, 客户端导入导出)
- [x] `-1 --single-transaction` (`runStatement` autoCommit 串接 + commit/rollback)
- [x] `.dmpass` (对齐 psql `.pgpass`, `util/dmpass.ts`, 权限校验 + 通配 + 转义)
- [x] `-P linestyle=ascii|unicode` (box-drawing 表格, 对齐 psql linestyle)
- [x] 配置支持 YAML (优先) / JSON, 全局 `~/.config/dmsql/config.{yaml,json}`
- [x] 修复: 多个 `-c` 之间的语句边界 (`extractItems` 每来源 flush)
- [x] SEA 单文件可执行打包脚本 (`scripts/build-sea.mjs`, 实验性, 本机构建)
- [x] 导出/导入 (迁移) -- **纯客户端逻辑导出, 独立 bin `dmdump`** (同包多 bin, 生成 `.sql`, `dmsql -f` 回放; 零外部依赖, 见 [06-logical-dump.md](06-logical-dump.md)) . **v1 已落地**: 纯函数 `toSqlLiteral` (单测) + 表 DDL (`GET_DDL`) + 逐行 INSERT (`extendedMetaData` 取列类型) ; `-n/-N/-t/-T` 选择, `--schema-only/--data-only/--clean/--owner/--target-schema`, `-f/-F/-v`; 真库 round-trip 通过 (**手测, 需活库**; 自动化 round-trip 待补) . v2 (整 schema 对象顺序/序列/索引/FK/大表 CSV) , v3 (视图/过程/触发器) , 可选 A (`dexp` 转发) 待续.
- [x] `\set` 变量系统 (M5-a, `core/vars.ts`: `:name`/`:'name'`/`:"name"` 插值 + 自动变量)
- [x] REPL 内分页 (pager 与 readline 协作, 见 M3)

## M5 -- 脚本能力 (对齐 psql)

- [x] `-v` / `--variable` / `--set NAME=VALUE`: 命令行预置变量 (供 `:name` 插值, 含控制变量)
- [x] `ON_ERROR_STOP`: 默认出错继续 (对齐 psql, 退出码仍为 1); `on` 或 `-1` 时首错即停
- [x] `-e` / `--echo-queries` (`ECHO=queries`) , `-E` / `--echo-hidden` (`ECHO_HIDDEN`); 回显走 stderr
- [x] 高频客户端命令: `\g` `\gx` `\gset` `\gdesc` `\p` `\r` `\w` `\s` `\o` `\!` `\cd` `\echo` `\qecho` `\warn` `\watch`
- [x] psql 格式短别名 (REPL): `\a` (切 unaligned) / `\t` (切 tuples-only) / `\f [char]` (字段分隔符) -- 映射现有 `\pset` 项
- [x] 变量/交互: `\prompt [text] name` (读一行入变量) ; `\getenv name envvar` / `\setenv envvar [val]` (环境变量 ↔ `:var`)
- [x] 结果管道: `\o |cmd` / `\g |cmd` 把查询结果 pipe 给 shell 命令 (less/jq/wc, 经 `sh -c`, 同 `\!` 信任级)
- [x] 终端字节编码: `\encoding [enc]` 查看/切换 (默认 `utf8` 适配现代终端, Windows 老 cmd 用 `DMSQL_ENCODING=gb18030`/`\encoding gb18030`) ; 输出收口 stdout/stderr 一处拦截转码, 非交互输入 (`-f`/stdin/`\i`) 按同一编码解码 (iconv-lite) ; 非 psql 的 client_encoding 而是"读写终端的字节编码"; REPL 交互输入受 Node readline 限制仍 utf8 (已知局限) (`src/core/encoding.ts`)
- [x] 对象内省: `\ds` `\sf[+]` `\sv[+]` `\dt+` `\dtS` (CLOB 定义经全局 `fetchAsString` 转字符串; `+` 源码带行号) ; `\dm[+]` 物化视图 (ALL_MVIEWS) ; `\db[+]` 表空间 (DBA_TABLESPACES/DBA_DATA_FILES) ; `\dp`/`\z` 对象权限 (DBA_TAB_PRIVS) ; `\dconfig` 参数 (V$PARAMETER)
- [x] `.dmsqlrc` 启动脚本 (对齐 `.psqlrc`, 支持 `$DMSQLRC` 覆盖)
- [x] `\d <pat>` 多区块增强 + 通配 (对齐 psql) : 解析匹配的表/视图, 逐个输出 列 + Indexes + Primary key + Foreign-key + Check (空区块跳过, `src/meta/describe.ts`)
- [x] 脚本流程控制: `\if`/`\elif`/`\else`/`\endif` 条件块 (两路通用, `src/core/cond.ts`) ; `\gexec` 把结果每格当 SQL 执行 (REPL-only, 同 `\g` 家族)
- [x] `format=wrapped` (超宽列折行, 对齐 psql `\pset format wrapped`) : 收窄最宽列至目标宽度 (`\pset columns` / `-P columns` / 终端宽), 续行末尾 `+` 标记 (`render/table.ts` `renderWrapped`)
- [x] 小功能打磨: Tab 补全 (`\pset` 键/值, `\x` 值, `\d*`/`\sv`/`\sf` 后补表名) ; `\x auto` (超宽自动转扩展) ; `\copy` 支持 `null`/`delimiter`/`stdin`/`stdout` ; `\i`/`\ir` 脚本 include ; `\password` (隐藏输入改密, 不进历史)
- [x] `-l`/`--list` 列 schema 后退出 (等价 `\dn`, 尊重输出格式) ; `--list-services` 列配置 service 后退出 (不连库, dmsql 特有)
- [x] 取数类型修复: BIGINT (JS `bigint` → 十进制串, 不再 "Do not know how to serialize a BigInt") ; CLOB 普通 select 显示全文 (不再 `[object Object]`) ; BLOB → `0x` 十六进制; 高精度 NUMBER 不再被 double 截断 (全局 `fetchAsString=[CLOB,NUMBER]` + `fetchAsBuffer=[BLOB]` + `cellToString` 健壮化)
- [x] `\c` 增强 (对齐 psql) : `\c [schema [user [host [port]]]]` -- 用户/主机不变仅 `SET SCHEMA`; 改用户/主机→重连 (密码: 同 host/port/user 复用/.dmpass/隐藏提示) ; 决策抽成纯函数 `repl/connect-plan.ts` (可测) . 切 service 独立成 `\cservice <service>`, `\dservice [service]` 查看 service 详情, 修掉"非 service 名报错 / service 无密码即失败"

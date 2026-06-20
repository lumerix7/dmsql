# 元命令 → DM 数据字典映射（M2）

REPL 与 `-c`/`-f` 都可用。真正查 DM 数据字典生成结果。

| 元命令 | 含义 | DM 字典来源（示意） |
|--------|------|--------------------|
| `\l` | 列数据库/实例 | `V$DATABASE` / `V$INSTANCE` |
| `\dn` | schema 列表 | `DBA_OBJECTS` / `ALL_USERS` |
| `\dt [pat]` | 表 | `ALL_TABLES` / `USER_TABLES` |
| `\dv [pat]` | 视图 | `ALL_VIEWS` |
| `\di [pat]` | 索引 | `ALL_INDEXES` |
| `\df [pat]` | 函数/过程 | `ALL_PROCEDURES` |
| `\du` | 用户/角色 | `DBA_USERS` / `DBA_ROLES` |
| `\d <table>` | 表结构 | `ALL_TAB_COLUMNS` + `ALL_CONSTRAINTS` |
| `\d+ <table>` | 表结构详细 | 上 + `ALL_COL_COMMENTS` + 索引/存储 |
| `\c <alias>` | 切换连接 | 配置 + 重建连接 |
| `\conninfo` | 当前连接信息 | 本地状态 |
| `\timing` / `\x` / `\pset` / `\set` | 开关与变量 | 本地状态 |
| `\i <file>` | 执行脚本 | sql-splitter |
| `\o <file>` | 重定向输出 | render |
| `\copy ... to/from` | 导入导出 | query-engine + formats（M4） |

约定：

- `pat` 支持 psql 风格通配（`*`/`?` → SQL `LIKE`），按当前 schema 过滤。
- 元命令实现集中在 `src/meta/catalog.ts`（SQL 模板）+ `src/meta/registry.ts`（注册与解析）。
- 列出类元命令复用 render 的 aligned 表格输出，保持视觉一致。

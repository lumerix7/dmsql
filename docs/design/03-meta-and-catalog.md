# 元命令 → DM 数据字典映射 (M2)

REPL 与 `-c`/`-f` 都可用. 真正查 DM 数据字典生成结果.

| 元命令                              | 含义                   | DM 字典来源 (示意)  |
|-------------------------------------|------------------------|--------------------|
| `\l`                                | 列数据库/实例          | `V$DATABASE` / `V$INSTANCE` |
| `\dn`                               | schema 列表            | `DBA_OBJECTS` / `ALL_USERS` |
| `\dt [pat]`                         | 表                     | `ALL_TABLES` / `USER_TABLES` |
| `\dv [pat]`                         | 视图                   | `ALL_VIEWS` |
| `\di [pat]`                         | 索引                   | `ALL_INDEXES` |
| `\df [pat]`                         | 函数/过程              | `ALL_OBJECTS` |
| `\ds [pat]`                         | 序列                   | `ALL_SEQUENCES` |
| `\du`                               | 用户/角色              | `DBA_USERS` / `DBA_ROLES` |
| `\d <pat>`                          | 表/视图结构 (多区块, 支持通配) | 解析 `ALL_OBJECTS` + 列 `ALL_TAB_COLUMNS` + 索引 `ALL_INDEXES`/`ALL_IND_COLUMNS` + 主键/外键/检查 `ALL_CONSTRAINTS`/`ALL_CONS_COLUMNS` |
| `\d+ <pat>`                         | 表结构详细             | 上 + 列注释 `ALL_COL_COMMENTS` |
| `\dt+`                              | 表 + 注释              | `ALL_TABLES` + `ALL_TAB_COMMENTS` |
| `\dtS` (S 修饰)                     | 跨所有 schema (含系统) | owner 不限当前 schema |
| `\sv <view>`                        | 视图定义源码           | `ALL_VIEWS.TEXT` (CLOB→字符串)  |
| `\sf <func>`                        | 函数/过程源码          | `ALL_SOURCE` 按 `LINE` 拼接 |
| `\c [schema [user [host [port]]]]`  | 切 schema 或重连       | 用户/主机不变→仅 `SET SCHEMA`; 改用户/主机→重连 (密码: 同 host/port/user 复用/.dmpass/隐藏提示); `-` 保留当前 |
| `\cservice <service>`               | 切配置的 service       | 按 service 重连 (dmsql 特有) |
| `\dservice [service]`               | 查看配置 service       | 列全部 service 或指定 service 的解析结果; 不连接数据库 |
| `\conninfo`                         | 当前连接信息           | 本地状态 |
| `\timing` / `\x` / `\pset` / `\set` | 开关与变量             | 本地状态 |

客户端侧 (不发数据库, `meta/client.ts`, 两路通用) :

| 元命令          | 含义 |
|-----------------|------|
| `\! [cmd]`      | 执行 shell 命令 (无参开子 shell)  |
| `\cd [dir]`     | 改变工作目录 |
| `\echo [text]`  | 写 stdout |
| `\qecho [text]` | 写查询输出流 (受 `\o` 影响)  |

REPL-only (查询缓冲/会话, `repl/shell.ts`) :

| 元命令              | 含义 |
|---------------------|------|
| `\g [file]`         | 执行查询缓冲 (空则复用上条; 可选写文件)  |
| `\gx`               | 执行查询缓冲并扩展显示 |
| `\gexec`            | 执行查询缓冲, 把结果每个单元格当 SQL 顺序执行 (对齐 psql) |
| `\p` / `\r`         | 显示 / 清空查询缓冲 (`\p` 空缓冲回退显示上条)  |
| `\o [file]`         | 重定向查询结果到文件 (无参回 stdout)  |
| `\watch [sec]`      | 每 sec 秒重跑上条查询 (Ctrl-C 停止)  |
| `\i <file>`         | 执行脚本 (honor `ON_ERROR_STOP`)  |
| `\e`                | 外部编辑器编辑后执行 |
| `\password [user]`  | 改密 (隐藏输入两次 → `ALTER USER`; 不进历史/不上命令行)  |
| `\copy ... to/from` | 导入导出; 选项 `csv`/`tsv`/`header`/`null '<s>'`/`delimiter '<c>'` (`meta/copy.ts`)  |

普通查询执行/取数期间 `Ctrl-C` 通过关闭当前连接中断本次操作; 后续 SQL 自动重连. 该行为不包含语句超时控制.

启动脚本: `~/.dmsqlrc` (或 `$DMSQLRC`, 对齐 `.psqlrc`) -- 进入 REPL 前逐条执行其中的元命令/SQL.

条件流程控制 (脚本与 REPL 两路通用, `src/core/cond.ts`):

| 元命令 | 含义 |
|--------|------|
| `\if EXPR` | 表达式为真则进入分支; EXPR 经 `:var` 插值后按布尔解析 (`on`/`off`/`1`/`0`/`true`/`false`/`yes`/`no`) |
| `\elif EXPR` | 前面分支都未取且本表达式为真则进入 |
| `\else` | 前面分支都未取则进入 |
| `\endif` | 结束本 `\if` 块 |

非活动分支里 SQL 与其它元命令都跳过, 仅 `\if/\elif/\else/\endif` 仍处理以跟踪嵌套; 死分支不对表达式求值 (避免对未取分支报错). 脚本结束仍有未闭合 `\if` 即报错 (退出码 1).

约定:

- `pat` 支持 psql 风格通配 (`*`/`?` → SQL `LIKE`) , 默认按当前 schema 过滤; `S` 修饰跨所有 schema.
- `+` 详细, `S` 系统对象两个尾部修饰可组合 (如 `\dt+`, `\dtS`) .
- 元命令实现集中在 `src/meta/catalog.ts` (SQL 模板) + `src/meta/registry.ts` (注册与解析) + `src/meta/client.ts` (客户端命令) .
- `\d <pat>` 支持通配 (对齐 psql) : `src/meta/describe.ts` 先用 `resolveRelations` (查 `ALL_OBJECTS`) 解析出所有匹配的表/视图, 再对每个输出多区块详情 (列 / Indexes / Primary key / Foreign-key / Check) ; 表头按类型显示 `Table`/`View`, 视图只有列区块. 空区块跳过, 无匹配即"Did not find any relation". 列名拼接用 `LISTAGG`. autoCommit 透传 (`-1` 下不提交挂起事务) .
- 取数类型策略 (`query-engine.ts` 全局): `fetchAsString=[CLOB,NUMBER]` -- CLOB 取全文 (否则 resultSet 下是 Lob 对象, 渲染成 `[object Object]`; `\sv`/`\sf` 也靠此) , NUMBER 取字符串避免大整数/高精度被 JS double 截断; `fetchAsBuffer=[BLOB]` -- BLOB 取 Buffer (再由 `cellToString` 转 `0x` 十六进制) . BIGINT 若返回 JS `bigint`, 由 `render/value.ts cellToString` 转十进制串 (不进 JSON.stringify) . 代价: 巨大 LOB 整列入内存, 海量导出请用 `\copy` / 选列.

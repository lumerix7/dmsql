# 架构（Architecture）

## 单核心双前端

非交互模式（M1）与 REPL（M3）共享同一套核心模块，避免两套逻辑漂移。

```
src/
  cli.ts                 # 入口：解析全局 flag，分派 非交互 / REPL
  runner.ts              # 非交互执行器：聚合 -c/-f/stdin → 执行 → 渲染
  core/
    types.ts             # 公共类型
    connection.ts        # 连接 + 连接池（封装 dmdb.getConnection）
    query-engine.ts      # execute / query(游标分批，async 迭代)
    sql-splitter.ts      # 按 ; 拆多语句，跳过引号/注释/PL-SQL 块，识别 \ 元命令
    error-mapper.ts      # DBError.errCode → 友好信息（含 v$ 提示）
  config/
    config-manager.ts    # 配置文件 + 环境变量 + CLI flag 合并（优先级）
  render/
    table.ts             # psql 风格对齐表格（含 NULL 显示、对齐）
    formats.ts           # csv / tsv / json 输出
    index.ts             # 渲染分派：依据 format/-A/-t/-F/-o
  meta/                  # M2：元命令 → 数据字典
  repl/                  # M3：交互式 shell
```

## query-engine（核心）

三类执行路径：

- `execute(sql, binds)`：DML/DDL，返回 `rowsAffected`。
- `query(sql, binds, batch=1000)`：`resultSet:true` + `getRows(N)` 循环，**默认路径**。
  返回 `{ columns: ColumnMeta[], rows: AsyncIterable<Row> }`，渲染层边取边输出，内存恒定。
- `queryStream(sql)`（M2/M4）：超大导出直连 `toQueryStream()`。

判定：`conn.execute(sql, binds, {resultSet:true, outFormat: OUT_FORMAT_OBJECT})`
返回含 `resultSet` → 查询；否则视为 DML，读 `rowsAffected`。

`ColumnMeta` 来自 `result.metaData`：`{ name, dbTypeName, precision, scale, nullable }`，
供渲染层决定对齐方式（数值右对齐）与 `\d`（M2）。

## sql-splitter

- 按 `;` 拆分，正确跳过：单/双引号字符串、`--` 行注释、`/* */` 块注释。
- PL-SQL 块（`BEGIN ... END;`、`CREATE ... AS ... ;` 等）需整体提交，不被内部 `;` 误拆（M1 先做基本引号/注释跳过，PL-SQL 块识别在 M2 完善）。
- 行首 `\` 识别为元命令（REPL 与 `-f` 共用，M2 起生效）。

## error-mapper

`DBError.errCode` → 友好信息。重点：`-2106 无效的表或视图名` 且原文含可能被 shell
吃掉 `$` 的 `v`/`gv`/`x` 裸名时，附加 `v$` 提示（见 04-vdollar-pitfall.md）。
`--verbose` 时打印原始 errCode + stack。

## 渲染（render）

- **aligned**（默认）：等宽列对齐，列宽 = max(列名, 各单元格)；数值右对齐、文本左对齐；
  NULL 显示为可配置串（默认空）；分隔线 `---+---`；页脚 `(N rows)`。
- **unaligned `-A`**：字段以 `-F` 分隔（默认 `|`），无padding、无边框。
- **csv / tsv / json**：脚本/导出友好；csv 走 RFC4180 转义。
- `-t` 去表头与页脚；`-o` 写文件；非 TTY 自动禁用颜色与 pager（pager 见 M2）。
- aligned/json 需要全量行做对齐/序列化，先收集后渲染；csv/tsv 可随游标增量输出。

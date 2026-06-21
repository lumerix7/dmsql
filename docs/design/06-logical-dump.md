# 逻辑导出 / 导入 (dump / restore) -- 设计 (未实现)

> 状态: **设计阶段, 暂不实现**. 决策见下; 落地分期见末尾.

## 背景与决策

roadmap 原有一项 "封装 DM 的 `dexp`/`dimp` 导入导出". 评估后:

- `dexp` / `dimp` 是 **DM 客户端的外部二进制** (在 DM `bin/` 下) , 与 Node 驱动 `dmdb` 无关.
  封装它们只能 `child_process` spawn, 因此**强依赖外部工具**: 需装 DM 客户端, `dexp`/`dimp`
  在 `PATH` 或可配 `DM_HOME/bin`. 本机当前**未安装** (连测都无法测) .
- 已验证 DM 支持 Oracle 兼容的 `DBMS_METADATA.GET_DDL` (取对象 DDL) 与
  `DBMS_METADATA.SET_TRANSFORM_PARAM` (控制输出) -- 故可做**纯客户端逻辑导出**, 零外部依赖.

**决策: 走纯客户端逻辑导出 (方案 B)** , 类似 `pg_dump`/`mysqldump` 但自包含, 可测.
产物是 `.sql` 脚本 (DDL + 数据) , 用 `dmsql -f` 即可回放 (复用 PL/SQL 块 `/` 终止, `\copy`,
`ON_ERROR_STOP` 等已有能力) , 无需新的 restore 子系统.

`dexp`/`dimp` 封装 (方案 A) 仅作为**可选的"环境已装工具时"快捷转发**后置, 不作主力.

## 目标 / 非目标

目标 (v1):
- 导出**单表或一组表**的结构 + 数据为 `.sql`, 可被 `dmsql -f` 完整回放重建.
- 各数据类型字面量正确转义 (字符串/数值/大整数/NULL/日期时间/BLOB/CLOB) .
- 输出可控: 仅 DDL / 仅数据 / DDL+数据.

目标 (后续):
- 整 **schema** 导出: 自动按依赖顺序 (序列 → 表 → 数据 → 约束/索引 → 外键 → 视图 → 过程) .
- 大表数据走 CSV (复用 `\copy`) 而非逐行 INSERT.

非目标 (首版明确不做):
- 权限/角色/同义词/分区物理属性/统计信息/表空间 (这些用方案 A 的 `dexp` 才全) .
- 跨 DM 大版本/异构库迁移保真.
- 增量/一致性快照 (无 flashback/SCN 语义) .

## 命令表面 (待定, 倾向)

非交互 (主力, 便于脚本/重定向) :

```
dmsql -C prod --dump                      # 导出当前 schema 全部表 (DDL+数据) 到 stdout
dmsql -C prod --dump patrol_point         # 单表
dmsql -C prod --dump 'patrol_*'           # 通配 (同 \d 的 pattern 规则)
dmsql -C prod --dump --schema-only ...     # 仅 DDL
dmsql -C prod --dump --data-only ...       # 仅数据
dmsql -C prod --dump ... -o backup.sql     # 写文件 (复用 -o)
```

- 回放: `dmsql -C dev -f backup.sql` (无需新命令) ; 建议脚本头 `\set ON_ERROR_STOP on`
  (注意 **DM 的 DDL 自动提交**, `-1` 单事务对含 DDL 的回放无回滚意义, 见限制) .
- `--dump` 与 `-c`/`-f`/REPL **互斥**: 给了 `--dump` 即只导出后退出 (同 `-l` 的处理) ; 0 匹配给出明确提示.
- REPL 内可后补 `\dump <pattern> [file]` (复用同一实现) .
- 命名/flag 最终定稿前再确认 (`--dump` vs 子命令; `--schema-only`/`--data-only` 对齐 pg_dump) .

**回放可移植性 (关键决策)**:
- **owner 限定**: `GET_DDL` 与本设计的 INSERT 默认带 `"OWNER"."TAB"`, 直接回放会重建到**原 schema**.
  迁移到别的 schema 需 `--no-owner` (去掉 owner 限定, 输出无 schema 前缀 + 脚本头 `SET SCHEMA`) , 对齐
  `pg_dump --no-owner`/search_path. **首版就要决定默认**: 倾向默认 `--no-owner` (更适合"迁移") , 保留
  限定为可选.
- **单文件 vs 目录束**: 纯 INSERT 时 `.sql` 自包含; 一旦走 **CSV 路 (`\copy ... from sidecar.csv`)**, `.sql`
  会引用外部 CSV → **不再是单文件** (像 pg_dump 的 directory 格式) . 需明确: 默认走 INSERT 保持单文件;
  CSV 路产出"一个目录" (含 `.sql` + 多个 `.csv`) , 文档/提示说清, 别让用户以为单文件可搬走.

## 导出流程与对象顺序 (依赖安全)

为保证 `-f` 回放不因依赖/外键失败, 顺序:

1. `SET_TRANSFORM_PARAM`: 关 `STORAGE`/`SEGMENT_ATTRIBUTES` (去物理属性) , 开 `SQLTERMINATOR`/`PRETTY`.
2. **序列** (`GET_DDL('SEQUENCE', ...)`) -- 表默认值可能引用.
3. **表结构** (`GET_DDL('TABLE', ...)`) , 但**剥离外键** (FK 延后) ; PK/UNIQUE/CHECK 可随表或随后.
4. **数据** (逐表 INSERT 或 CSV) -- 此时无 FK, 任意表序均可载入.
5. **索引** (`GET_DDL('INDEX', ...)`, 跳过 PK/UNIQUE 自动建的) .
6. **外键** (`GET_DDL('REF_CONSTRAINT', ...)`) -- 全部数据到位后再加.
7. **视图 / 过程 / 函数 / 触发器** (按依赖, 末尾) .

> FK 剥离/延后: 用 `SET_TRANSFORM_PARAM(..., 'CONSTRAINTS_AS_ALTER', true)` 或 `'REF_CONSTRAINTS', false`
> 控制 (DM 具体支持的参数名**待验证**) ; 退路: 表 DDL 用 `'CONSTRAINTS', false`, 之后单独
> `ALTER TABLE ADD CONSTRAINT` (PK/UNIQUE/CHECK/FK 各自 `GET_DDL('CONSTRAINT'/'REF_CONSTRAINT')`) .

## 数据导出: INSERT 字面量转义

逐行 `INSERT INTO "owner"."tab" ("c1",...) VALUES (...);` (列名显式, 抗列序差异) .

> **关键: 字面量引不引号必须按"列类型"(`metaData.dbTypeName`)判, 不能看 JS 值类型.**
> 因为取数策略 `fetchAsString=[CLOB,NUMBER]` 把 NUMBER 也变成了 JS 字符串 -- 此时 `'123'` (VARCHAR)
> 与 `'123'` (NUMBER) 在 JS 层无法区分, 只有列元数据知道该输出 `'123'` 还是 `123`. 故
> `toSqlLiteral(val, colDbTypeName)` **必须吃列类型**.
>
> **标识符大小写**: 本库实测对象名是带引号小写存储的 (如 `"patrol_point"`/`"id"`) . owner/表名/列名
> 一律从数据字典取**精确大小写**并用双引号包 (`GET_DDL` 输出已如此; INSERT 的表名/列名同样从
> `ALL_TAB_COLUMNS` 取精确名) . pattern 解析可大小写不敏感 (DM `LIKE` 实测不敏感) , 但产出的标识符要精确.

按列值类型 (`dbTypeName`) 转义 (与 `render/value.ts` 同源的类型认知, 但目标是 **SQL 字面量**而非显示) :

| 类型 | 字面量 |
|------|--------|
| NULL | `NULL` |
| 字符串 (VARCHAR/CHAR/CLOB) | `'...'`, 内部 `'` → `''`; 超长 CLOB 考虑分块拼接 (`||`) 或 `\copy` |
| 整数/BIGINT | 原样十进制 (BIGINT 经 `bigint`→字符串, 见 query-engine 取数策略) |
| 高精度 NUMBER | 原样数字串 (已 `fetchAsString=[NUMBER]`, 不丢精度) |
| FLOAT/DOUBLE | 原样; 注意特殊值 (NaN/Inf) 是否需特判 (**待验证**) |
| 日期/时间戳 | `TO_DATE('YYYY-MM-DD HH24:MI:SS', ...)` / `TO_TIMESTAMP(...)` 显式格式, 避免 NLS 依赖. **JS `Date` 会丢分秒精度与时区**; 高保真应对 TIMESTAMP(N)/带时区列改用 `fetchAsString` 取原串再包 `TO_TIMESTAMP[_TZ]` (待验证) |
| BLOB/二进制 | `HEXTORAW('AABB...')` (BLOB 经 `fetchAsBuffer` → Buffer → hex) |
| 布尔/BIT | DM 对应字面量 (**待验证**) |

- 批量: 可多行 `INSERT ALL` 或多 `VALUES` 组以提速; 首版可先逐行 (简单, 稳) .
- 大表阈值: 超过 N 行/字节改用 `\copy <tab> from <csv>` (在脚本里) + 旁路 CSV 文件; v2.

## 限制 / 风险

- **内存**: 逐行读全表; 大表建议 CSV 路 (与现有 `\copy`/取数策略的 LOB 内存权衡一致) .
- **类型覆盖**: 自定义类型/数组/空间类型等首版可能不支持, 需逐个补字面量规则.
- **对象覆盖**: 视图/过程/触发器的 `GET_DDL` 需逐类在真库验证 (系统视图 GET_DDL 实测返回空) .
- **依赖排序 (难点)**: 视图引用视图/表, 过程互相调用 -- 严格拓扑排序复杂. v3 退路: 用
  `CREATE OR REPLACE` + 回放时不因单个失败中断 (默认 `ON_ERROR_STOP off`) , 或借 `GET_DDL` 的
  依赖序; 不追求一次成功.
- **DDL 自动提交**: DM 的 DDL 即时提交, 回放含 DDL 时 `-1` 无法整体回滚; 失败需手动清理/重来.
  数据-only 回放 (`--data-only` 进已存在的表) 才能配 `-1` 原子.
- **保真**: 权限/分区/统计/同义词等不导出; 需要全保真请用方案 A (`dexp`) .

## 分期

- **v1**: `--dump [pattern]` + `--schema-only`/`--data-only` + `--no-owner` (默认去 owner 限定, 利于迁移; 可关) ; 表 DDL (`GET_DDL('TABLE')`, 去存储) + 逐行 INSERT (列名/类型从 `ALL_TAB_COLUMNS` 精确取) ; 单表/通配多表; `-o` 落盘单文件. 字面量转义抽成**纯函数** `toSqlLiteral(val, colDbTypeName)` 便于单测.
- **v2**: 整 schema (对象顺序 + FK 延后 + 索引/序列) ; 大表 CSV 路.
- **v3**: 视图/过程/函数/触发器 DDL.
- **可选 A**: `--dump --native` → 检测并 spawn `dexp` (装了工具时) , 纯参数转发; 未装则报清晰错误.

## 测试策略

- 纯函数 `toSqlLiteral` 全类型单测 (string 转义/NULL/date/blob hex/number 精度) .
- DDL 拼装/对象顺序: 用 mock 或对真库小样本断言关键片段.
- 真库 round-trip: `--dump` → 新 schema `-f` 回放 → 校验行数 + `\d` 结构一致 (类似已有 `\copy` round-trip 测法) .

## 待验证 (实现前)

- `GET_DDL` 对 用户 VIEW / PROCEDURE / FUNCTION / TRIGGER / INDEX / SEQUENCE / REF_CONSTRAINT 的可用性与输出.
- `SET_TRANSFORM_PARAM` 在 DM 上支持的参数名 (STORAGE/SEGMENT_ATTRIBUTES/CONSTRAINTS/REF_CONSTRAINTS/PRETTY/SQLTERMINATOR) .
- FLOAT 特殊值, BIT/布尔, 自定义类型的字面量写法.
- `GET_DDL` 能否直接去 owner (生成不带 schema 前缀的 DDL) , 否则需文本剥离 `"OWNER".` 前缀.
- TIMESTAMP(N) / WITH TIME ZONE 的精确取回 (Date 丢精度) 与 `TO_TIMESTAMP[_TZ]` 写法.
- CSV 路的"目录束"布局与 `\copy` 在回放脚本里的相对路径处理.

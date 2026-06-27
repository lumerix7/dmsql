# 逻辑导出 / 导入 (dump / restore) -- 设计与实现

> 状态: **v1-v3 已实现并有真库 round-trip 集成测试**. 形态为独立 bin `dmdump`; 已知边界见末尾.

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

### 形态决策 (已定稿): 独立 bin `dmdump`

导出做成**独立可执行 `dmdump`**, 与主程序 `dmsql` 同包多 bin -- 而**不是** `dmsql` 的一个 flag,
也**不是** `dmsql dump` 子命令. 理由:

1. **对齐 psql**: 整个项目的立身之本是镜像 psql; psql 世界里 dump 从来是独立的 `pg_dump`,
   既非 `psql --dump` 也非 `psql dump`. 独立 bin = 最对齐.
2. **flag 冲突**: `dmsql` 已占用 `-t`(=`--tuples-only`, 恰是 pg_dump 的 `--table`) , `-c`(command) ,
   `--service`(service) , `-F`(field-separator) , `-f`(file) . dump 想要的 `-t table`/`-a`/`-s`/`-n` 塞进
   `dmsql` 会正面撞车; 独立 bin 里这些短选项才自由可用.
3. **子命令破坏模型, 且与位置参数打架**: psql/dmsql 无任何子命令 (只有 flag + 位置参数 + 元命令) .
   `dmsql dump` 会被 commander 当成 `[schema]` 位置参数吃掉 -- 故否决.
4. **不做 `dmrestore`**: `pg_restore` 只为 pg_dump 的 custom/archive 格式存在; 本方案产出纯 `.sql`,
   回放即 `dmsql -f`, 天然无需还原 bin.

**打包**: `package.json` `bin` 改为对象 `{ "dmsql": "dist/cli.js", "dmdump": "dist/dmdump.js" }`;
esbuild 增第二 entry; `install.sh` 文案/清理补第二个 bin 名 (`npm i -g` 会按 `bin` 每个 key 自动建
软链, 无需手写 symlink) . dump 逻辑落 `src/dump/`, 两个入口共用 core (`core/connection`,
`core/query-engine` 的全局 `fetchAsString/fetchAsBuffer`, `render`, `meta/catalog`) , 零重复.
命名取 `dmdump` (无下划线, 随 `dmsql`/DM 自家 `dexp`/`dimp` 的 house style; 不取 `dm_dump`) .

**单包 vs 拆包 / 包名 (已定)**: **单包多 bin, 不拆独立包**. 拆 `@damengdb/dmdump` 独立包要么复制
core 要么再抽第三个共享库 (3 包 monorepo) , 而用 dmdump 者必装 dmsql, 独立安装收益≈0, 否决.
**包名维持 `@damengdb/dmsql` 不改** (`dmcli`/`dm-client` 等): 当前未发布, 且不一定发布, 包 `name`
仅 `npm publish`/`npm i <name>` 才有意义, 用户实际敲的 `dmsql`/`dmdump` 来自 `bin` 的 key 而非
`name`; dmsql 是旗舰与项目身份 (类比 `typescript` 包发 `tsc`/`tsserver`) . 若将来真扩成大套件
(5+ 工具) 再考虑改伞名.

## 目标 / 非目标

目标 (v1):
- 导出**单表或一组表**的结构 + 数据为 `.sql`, 可被 `dmsql -f` 完整回放重建.
- 各数据类型字面量正确转义 (字符串/数值/大整数/NULL/日期时间/BLOB/CLOB) .
- 输出可控: 仅 DDL / 仅数据 / DDL+数据.

目标 (后续):
- 整 **schema** 导出: 自动按依赖顺序 (序列 → **FK 拓扑排序的表 + 数据** → 索引 → 视图/过程; 实现见"导出流程与对象顺序") .
- 大表数据走 CSV (复用 `\copy`) 而非逐行 INSERT.

非目标 (首版明确不做):
- 权限/角色/同义词/分区物理属性/统计信息/表空间 (这些用方案 A 的 `dexp` 才全) .
- 跨 DM 大版本/异构库迁移保真.
- 增量/一致性快照 (无 flashback/SCN 语义) .

## 命令表面 (`dmdump`, 对齐 pg_dump)

连接 flag 与位置参数 **复用 `dmsql` 的解析** (共用 `config-manager.resolveConnection`) :
`-h -p -U -W -w --schema --service`, 位置参数 `[schema] [username]`. 对象选择用 dmdump 自己的
`-n <schema>`/`-N <schema>`(include/exclude, 可重复) , `-t <pattern>`/`-T <pattern>`(include/exclude,
可重复, 通配, 同 `\d` pattern 规则; `-t` 支持 `owner.name`) -- 此处 `-t` 自由, 取回 pg_dump 的 `--table` 本义.
内容控制 `--schema-only`/`--data-only`/`-c|--clean`(+`--if-exists`)/`--owner`/`--target-schema <name>`;
输出 `-f <file>`/`-F plain`/`-v`. 完整清单见 `dmdump -?` 与末尾"分期".

```
dmdump --service example                       # 导出当前/指定 schema 全部表 (DDL+数据) 到 stdout
dmdump --service example -t sample_table       # 单表
dmdump --service example -t 'sample_*'         # 通配
dmdump --service example -n EXAMPLE             # 指定 schema (位置参数 dmdump EXAMPLE 等效)
dmdump --service example --schema-only         # 仅 DDL
dmdump --service example --data-only           # 仅数据
dmdump --service example --target-schema SAMPLE # 脚本头注入 SET SCHEMA "SAMPLE"
dmdump --service example -f backup.sql         # 写文件 (-f 在 dmdump 里是输出文件)
```

- 回放: `dmsql --service sample -f backup.sql` (无需新命令/无 `dmrestore`) ; 默认脚本头**不写 `\set`** (纯 SQL 可移植) , 要"遇错即停"加 `dmsql -v ON_ERROR_STOP=on -f`
  (注意 **DM 的 DDL 自动提交**, `-1` 单事务对含 DDL 的回放无回滚意义, 见限制) .
- 0 匹配给出明确提示并以非 0 退出.
- REPL (`dmsql`) 内**不**提供 `\dump`: dump 是独立 bin 的职责, 保持 REPL 纯 psql 形态.
- `--schema-only`/`--data-only`/`--clean` 对齐 pg_dump; owner 默认去除 (见下) .

**回放可移植性 (关键决策, 已定稿)**:
- **owner 限定**: `GET_DDL` 与本设计的 INSERT 原带 `"OWNER"."TAB"`, 直接回放会重建到**原 schema**.
  **默认去掉 owner 限定** (输出无 schema 前缀, 利于"迁移") , 对齐 `pg_dump --no-owner`/search_path 精神;
  需保留限定时用 `--owner`. 注: CLI 用正向 flag `--owner`, 不用 commander 的 `--no-owner` 取反式
  (其默认固定为 true, 与本设计"默认去除"相反) .
- **落到哪个 schema**: 默认**不**自动写 `SET SCHEMA` -- 由回放端决定 (`dmsql --schema X -f` 或 `--service`) ;
  要把目标焊进脚本则用 `--target-schema <name>` 在脚本头注入 `SET SCHEMA "<name>"`. (pg_dump 无此 flag,
  本设计自创; 与回放端 `dmsql --schema` 部分冗余, 二选一即可.)
- **单文件**: 默认 INSERT 与 `--copy` 都是自包含 `.sql`; `--copy` 使用内联
  `\copy ... from stdin csv` + 数据 + `\.`，不生成 sidecar CSV，也没有相对路径问题.

## 导出流程与对象顺序 (依赖安全)

> ⚠ **本节已按 v2a 实测重写** (2026-06-25). 原设计的"剥离外键 / FK 延后"在本机 DM **不可行**
> (`GET_DDL('REF_CONSTRAINT')` 报"无效的对象类型", `SET_TRANSFORM_PARAM('REF_CONSTRAINTS'/`
> `'CONSTRAINTS_AS_ALTER')` 报"非法的参数数据") , 故改用**拓扑排序**. 详见末尾"分期 v2a 落地修正".

为保证 `-f` 回放不因依赖/外键失败, **已实现的实际顺序**:

1. ✅ `SET_TRANSFORM_PARAM`: 本机仅 `STORAGE` 生效, 其余 (`SEGMENT_ATTRIBUTES`/`SQLTERMINATOR`/`PRETTY`/`EMIT_SCHEMA`) 报不支持, 逐条 try/catch 跳过.
2. ✅ **序列** (`GET_DDL('SEQUENCE', ...)`) -- 排在表前 (表默认值可能引用) ; 仅整 schema 导出 (无 `-t`) 时随出.
3. ✅ **表 + 数据, 按 FK 依赖拓扑排序** (父表在前): 表 DDL 保持 `GET_DDL('TABLE')` 原样 (**PK/FK 内联, 不剥离**) , 用 `ALL_CONSTRAINTS` (R 型自 join 取 child→parent) 建依赖图 DFS 后序. **父先建先灌 → 子表内联 FK 创建时父表已在, 子数据引用的父行已存在**, 无需剥离/延后约束. 循环 FK 检测到 → 告警 + 尽力序 (回放可能需 `--disable-fk`, 见 v2b). 注: 实际产物**分阶段** (全部建表 → 全部数据 → 索引; 见下 4-7 步) , 非逐表交错.
4. ✅ **[可选 `--disable-fk`] 数据前 `ALTER TABLE ... DISABLE CONSTRAINT`** (全部 FK) -- 解循环 FK / 自引用行序; 默认关.
5. ✅ **数据** (逐表 INSERT, 拓扑序).
6. ✅ **[可选 `--disable-fk`] 数据后 `ENABLE CONSTRAINT`** (重校验).
7. ✅ **用户索引** (`GET_DDL('INDEX', ...)`, `GENERATED='N'` 过滤约束/系统索引; GET_DDL 已是 `CREATE OR REPLACE` 天然幂等; 随所导表出, 不限 schema 级) -- v2b.
8. ✅ **视图 / 函数 / 过程 / 触发器** (末尾; 仅整 schema 导出) -- v3. 视图注入 **`FORCE`** (`CREATE OR REPLACE FORCE VIEW`) → 顺序无关 (视图依赖视图/循环也能建, 首用重验) , `;` 终止; 函数/过程/触发器 `CREATE OR REPLACE` (顺序无关, 自动重编译) , **独占行 `/`** 终止.

> **`--clean` 的 DROP/TRUNCATE 走反序** (子表先于父表, 避免 FK 阻塞) ; 表全部 drop 后再 drop 序列.
> **`--disable-fk`** (✅ v2b): `ALTER TABLE ... DISABLE/ENABLE CONSTRAINT` DM 实测可用; 数据前 DISABLE 全部 FK, 数据后 ENABLE (ENABLE 重校验, 数据真不一致会报错). 已真库验证: 自引用链 1←2←3 物理序违反时, 默认回放只载入 1 行 + FK 违反, `--disable-fk` 载入全 3 行且 FK 回到 ENABLED. **注: 仍解不了真·表级循环的 CREATE** (内联 FK 在 CREATE 时需引用表已存在; 真 A↔B 循环需 FK 文本剥离+ALTER 重建, 未做).

## 数据导出: INSERT 字面量转义

逐行 `INSERT INTO "owner"."tab" ("c1",...) VALUES (...);` (列名显式, 抗列序差异) .

> **关键: 字面量引不引号必须按"列类型"(`metaData.dbTypeName`)判, 不能看 JS 值类型.**
> 因为取数策略 `fetchAsString=[CLOB,NUMBER]` 把 NUMBER 也变成了 JS 字符串 -- 此时 `'123'` (VARCHAR)
> 与 `'123'` (NUMBER) 在 JS 层无法区分, 只有列元数据知道该输出 `'123'` 还是 `123`. 故
> `toSqlLiteral(val, colDbTypeName)` **必须吃列类型**.
>
> **⚠ 实现修正 (v1 实测, 与上文假设冲突)**: dmdb 的 `result.metaData` **默认只有 `name`,
> 没有 `dbTypeName`** -- 直接按上文做会让所有列退化成字符串 (数值被错误加引号) . 必须在 `execute`
> 选项里传 **`extendedMetaData: true`** (node-oracledb 风格扩展) 才会带回
> `dbTypeName`/`precision`/`scale`/`nullable`. 已给 `runStatement` 加可选第 6 参 `extendedMetaData`
> (默认 false, 不影响 dmsql 显示路径) , dmdump 取数时置 true. DM 返回的 `dbTypeName` 形如
> `bigint`/`integer`/`text` (小写) 与 `FLOAT`/`VARCHAR` (大写) 混用, 故类型判定一律先 `toUpperCase`.
>
> **标识符大小写**: 对象名可能带引号小写存储 (如 `"sample_table"`/`"id"`) . owner/表名/列名
> 一律取**精确大小写**并用双引号包: `GET_DDL` 输出已如此; INSERT 的 owner/表名从 `ALL_TABLES` 取,
> 列名直接取自 `SELECT *` 的扩展元数据 (`extendedMetaData`, 见上 ⚠; **未走 `ALL_TAB_COLUMNS`**, 省一次
> 查询且列序天然对齐) . pattern 解析可大小写不敏感 (DM `LIKE` 实测不敏感) , 但产出的标识符要精确.

按列值类型 (`dbTypeName`) 转义 (与 `render/value.ts` 同源的类型认知, 但目标是 **SQL 字面量**而非显示) :

| 类型 | 字面量 |
|------|--------|
| NULL | `NULL` |
| 字符串 (VARCHAR/CHAR/CLOB) | `'...'`, 内部 `'` → `''`; 超长 CLOB 考虑分块拼接 (`||`) 或 `\copy` |
| 整数/BIGINT | 原样十进制 (BIGINT 经 `bigint`→字符串, 见 query-engine 取数策略) |
| 高精度 NUMBER | 原样数字串 (已 `fetchAsString=[NUMBER]`, 不丢精度) |
| FLOAT/DOUBLE | 原样; NaN/Inf 无合法裸字面量，退化为 `NULL` |
| 日期/时间戳 | DATE 用 `TO_DATE`; TIMESTAMP(N)/WITH TIME ZONE 先按列 `fetchInfo: STRING` 精确取回，再用 `TO_TIMESTAMP`/`TO_TIMESTAMP_TZ` 显式格式回放，保留 6 位小数秒与时区偏移 |
| BLOB/二进制 | `HEXTORAW('AABB...')` (BLOB 经 `fetchAsBuffer` → Buffer → hex) |
| BIT | 统一输出 `0`/`1` (INSERT 与 `--copy` 均一致). 本机 BOOLEAN 仅可作表达式类型，建表列报 `-6119 无效的数据类型` |

- 批量: 可多行 `INSERT ALL` 或多 `VALUES` 组以提速; 首版可先逐行 (简单, 稳) .
- 大表阈值自动切换尚未实现；当前由用户显式选择 `--copy`，数据仍内联在单个 `.sql` 中.

## 限制 / 风险

- **内存**: 逐行读全表; 大表建议 CSV 路 (与现有 `\copy`/取数策略的 LOB 内存权衡一致) .
- **类型覆盖**: 自定义类型/数组/空间类型等首版可能不支持, 需逐个补字面量规则.
- **对象覆盖**: VIEW/FUNCTION/PROCEDURE/TRIGGER 已验证; 包/类型/同义词等其它 schema 对象不导出.
- **依赖排序 (难点)**: 视图引用视图/表, 过程互相调用 -- 严格拓扑排序复杂. v3 退路: 用
  `CREATE OR REPLACE` + 回放时不因单个失败中断 (默认 `ON_ERROR_STOP off`) , 或借 `GET_DDL` 的
  依赖序; 不追求一次成功.
- **DDL 自动提交**: DM 的 DDL 即时提交, 回放含 DDL 时 `-1` 无法整体回滚; 失败需手动清理/重来.
  数据-only 回放 (`--data-only` 进已存在的表) 才能配 `-1` 原子.
- **identity / 自增列 (v1 未处理, TODO)**: `INSERT` 显式列出**所有**列 (含自增列) . 回放到带 identity
  的表可能报错或需 `OVERRIDING SYSTEM VALUE`. v1 不识别自增列; 后续应跳过该列或加 OVERRIDING 子句.
- **owner 文本剥离的误伤 (极低概率)**: `--owner` 默认关闭时用全局字符串替换去掉 DDL 里的 owner 前缀.
  表/序列/索引 (GET_DDL 带引号) 剥 `"OWNER".`; **视图/函数/过程/触发器 (v3) 的 GET_DDL 对大写名产
  不带引号的 `OWNER.`**, 故 `stripOwnerPrefix` 还按词边界剥 `\bOWNER\.` - 理论上会误伤这些对象**体内
  字符串字面量**里恰含 `<owner>.` 的内容 (如 owner=SYSDBA 且体内有 `'SYSDBA.bak'`). 概率极低, 已知;
  待 `EMIT_SCHEMA` 在 DM 可用后改回参数控制即可根治.
- **保真**: 权限/分区/统计/同义词等不导出; 需要全保真请用方案 A (`dexp`) .

## 默认格式 vs pg_dump (对比基线 + 配置 backlog)

> 2026-06-25 实测对比: 同一张表 (`sample_id int pk, sample_text varchar(50), sample_amount numeric(10,2), sample_date date`, 3 行,
> 含 `O'Brien`/中文/NULL) 分别用 `dmdump --service X -t T` (纯默认) 与 PG16 `pg_dump -t sample_table example`
> (纯默认, docker `postgres:16.10`) 导出. 样例存档见 commit 附记 / 会话 scratchpad
> `pg_default.sql` & `dmdump_default.sql`.

**两者形态同源** (纯 SQL, schema+data, →stdout, 不 DROP, 客户端 `-f` 回放),**默认取向不同**:
dmdump 默认 = **迁移友好** (去 owner / INSERT / 内联约束) ≈ `pg_dump --no-owner --inserts --column-inserts` + 去 schema 限定;
pg_dump 默认 = **原样备份回原库** (带 owner / COPY / 后置约束).

| 段 | pg_dump 16 默认 | dmdump 默认 |
|---|---|---|
| 包裹 | `\restrict`/`\unrestrict` (PG16) | 无 |
| 头 | `-- PostgreSQL database dump` + 版本注释 + ~10 行 `SET` + `search_path` | 2 行注释 (version + mode) + 可选 `SET SCHEMA`; 无 `\set`/无时间戳 (2026-06-25 改) |
| 建表 | `CREATE TABLE public.t` + `ALTER TABLE ... OWNER TO postgres` | `CREATE TABLE "T"` (无 owner / 无 OWNER TO) |
| 主键 | 数据**后**单独 `ALTER TABLE ONLY ... ADD CONSTRAINT ... PRIMARY KEY` | **内联** `NOT CLUSTER PRIMARY KEY("id")` |
| 数据 | `COPY ... FROM stdin` + 制表符 + `\.` | `INSERT` 逐行, 显式列名 |
| NULL | `\N` | `NULL` |
| 数值标度 | 保留 `99.50`/`1234.00` | 规范化 `99.5`/`1234` (回放进 NUMBER(10,2) 后存储等价) |
| 日期 | `2026-06-01` (纯 date) | `TO_DATE('2026-06-01 00:00:00', ...)` (DM DATE 含时分秒) |
| 标识符 | 全小写无引号 | 双引号保留字典精确大小写 |
| 尾 | `-- ... dump complete` | 无尾注 (DM 把末尾纯注释当空语句会解析报错) |

**配置 (✅ 已落地, 2026-06-25)**: dump 默认参数支持配置 - config.yaml 顶层 `dump:` (全局) +
`services.<name>.dump:` (per-service 覆盖), 可配 `owner`/`clean`/`ifExists`/`ifNotExists`/`targetSchema`;
优先级 **CLI flag > service.dump > 全局 dump > 内置默认** (布尔不传为 undefined, `?? cfg ?? 默认` 三态合并;
`--no-clean`/`--no-owner`/`--no-if-exists`/`--no-if-not-exists` 覆盖关掉). 对象选择 (`-n`/`-t`) 与
schema-only/data-only 仍每次指定 (对齐 pg_dump). `ifNotExists`: DM 支持 `CREATE TABLE/SEQUENCE IF NOT EXISTS`
(实测; `CREATE OR REPLACE TABLE` 不支持), 文本注入实现, 与 `clean` 互斥 (同给则 clean 胜 + 告警).
**默认值本身未动** (仍迁移友好: 去 owner / INSERT / 内联约束). 数据格式 (INSERT vs COPY/CSV, v2c),
后置约束 (贴近 pg_dump 风格) 仍为将来候选, 上表为调整基线.

## 分期

- **v1 ✅ 已实现**: 独立 bin `dmdump` (package.json 多 bin + esbuild 第二 entry; `npm i -g` 按 bin key 自动建软链, install.sh 仅补文案) ; 对象选择 `-n`/`-N`/`-t`/`-T` (均可重复, 通配, `-t` 支持 `owner.name`) ; 内容 `--schema-only`/`--data-only`/`--clean`(+`--if-exists`)/`--owner`(默认去 owner 限定, 利于迁移) /`--target-schema`(脚本头 `SET SCHEMA`) ; 输出 `-f`/`-F plain`/`-v`; 连接 flag 复用 dmsql. 表 DDL (`GET_DDL('TABLE')`, 去存储) + 逐行 INSERT (列名/类型经 `extendedMetaData` 从查询元数据精确取) ; 单表/通配多表; `-f` 落盘单文件. 字面量转义抽成**纯函数** `toSqlLiteral(val, colDbTypeName)`; 真库自动化 round-trip 覆盖结构、对象与逐值校验.
  - **落地修正记录** (与原设计冲突处, 后续接手务必知晓): ① `dbTypeName` 需 `extendedMetaData:true` 才有 (见上文 ⚠) ; ② 列类型直接从 `SELECT *` 的扩展元数据取, **未走 `ALL_TAB_COLUMNS`** (省一次查询, 列序天然对齐) ; ③ 本机 DM 上 `SET_TRANSFORM_PARAM` 仅 `STORAGE` 生效, `SEGMENT_ATTRIBUTES`/`SQLTERMINATOR`/`PRETTY`/`EMIT_SCHEMA` 均报不支持 (逐条 try/catch 跳过) , 故"去 owner"(默认; `--owner` 关闭) 靠**文本剥离 `"OWNER".` 前缀**实现 (非 `EMIT_SCHEMA`) ; ④ **不写尾部独立注释**: DM 把末尾纯注释片段当空语句会解析报错. (注: 2026-06-25 起脚本头也**不再写 `\set ON_ERROR_STOP on`** - 它是 dmsql 专属元命令, disql 等回放会报错; 去掉后无元命令 flush 缓冲, 前导注释附着到首条 SQL 安全, 已真库验证. 遇错即停改由回放端 `dmsql -v ON_ERROR_STOP=on -f`.)
- **v2a ✅ 已实现**: 整 schema 有序导出的核心 - **序列** (`GET_DDL('SEQUENCE')`) + **表按 FK 依赖拓扑排序** (父表先建先灌, 见下"落地修正"). 序列仅在 schema 级导出 (无 `-t`) 时随出; `--clean` 的 DROP/TRUNCATE 改为**反序** (子表先, 避免 FK 阻塞) , 表 DROP 后再 DROP 序列. 真库 round-trip 通过 (DV2SRC 含序列+父子表 FK → 别 schema 回放: 序列/2+2 行/FK 全部重建, `--clean` 二次回放幂等).
  - **落地修正 (与原设计冲突, 接手务必知晓)**: 原设计的 "FK 延后" 两条路在本机 DM **全不支持** - `GET_DDL('REF_CONSTRAINT',...)` 报"无效的对象类型", `SET_TRANSFORM_PARAM('REF_CONSTRAINTS'/'CONSTRAINTS_AS_ALTER', ...)` 报"非法的参数数据". 故改用**拓扑排序**: 表 DDL 保持 `GET_DDL('TABLE')` 原样 (PK/FK 内联) , 用 `ALL_CONSTRAINTS` (CONSTRAINT_TYPE='R' join 自身取 child→parent) 建依赖图, DFS 后序排父表在前. 纯函数 `orderByDependency(keys, edges)` (单测 6 例) . **不处理循环 FK** (A↔B): 检测到环 → 告警 + 尽力序 (回放可能需手工). `CONSTRAINTS=false` 参数本机**不报错** (区别于上面两个) 但未验证实际剥离效果, 未采用.
- **v2b ✅ 已实现 (索引 + `--disable-fk`)**: 用户索引导出 - `ALL_INDEXES` 过滤 **`GENERATED='N'`** (干净隔离: PK/UNIQUE 背书与系统索引 `INDEX335555xx` 都是 `GENERATED='Y'`) , `GET_DDL('INDEX')` (已是 `CREATE OR REPLACE` 天然幂等; STORAGE 经 `SET_TRANSFORM_PARAM` 去掉) , 数据后建, 随所导表出 (不限 schema 级) . 可选 `--disable-fk` (+ `--no-disable-fk` / config `disableFk`) : 枚举 `ALL_CONSTRAINTS` R 型, 数据前 `DISABLE`, 数据后 `ENABLE` (重校验) . dump 改为**分阶段** (序列 → 建表 → [禁 FK] → 数据 → [启 FK] → 索引) . 真库验证 + 集成测试加索引/disable-fk 断言. **未做**: 真·表级循环 FK 的 CREATE (需 FK 文本剥离) .
- **v2c ✅ 已实现 (`--copy`, 单文件)**: 选了"内联 `\copy from stdin`"路 (对齐 pg_dump plain, **不是目录束**) . 改 runner: `extractItems` 遇 `\copy ... from stdin` 吞后续行作数据到独占行 `\.` (新 item `copy-stdin`) , `-f`/嵌套 `\i`/REPL `\i` 三路都通; `copy.ts` 加 `CopyIO.inlineData` + `\copy t (列清单)` 解析 (`CopySpec.columns`, 原样保留引号). dmdump `--copy` (+ `--no-copy` / config `copy`): 数据 emit `\copy "t" (列) from stdin csv null '\N'` + CSV + `\.` 取代 INSERT; 值经纯函数 `toCsvField(val, dbType)` 转 CSV 裸文本 (日期/时间戳 ISO, BLOB hex 无 0x, 数值原样, NULL→`\N`, 空串保留) , 回放靠 DM 字符串 bind 隐式转换 (实测 DATE/TS/BLOB/NUMBER/BIGINT/中文/逗号引号全保真). 顺带修 `extractItems` flush **跳过纯注释/空白语句** (否则 `--data-only --copy` 无 SET SCHEMA 时头部注释被当空语句报错). **限制**: 文本字段含独占一行 `\.` 或字面 `\N` 与 COPY 协议冲突 (极罕见, 用默认 INSERT 规避); 阈值自动切换 (大表才 COPY) 未做, 现为全表 `--copy` 开关.
- **v3 ✅ 已实现 (视图/函数/过程/触发器)**: 一次查 `ALL_OBJECTS` (类型 IN VIEW/FUNCTION/PROCEDURE/TRIGGER) , `GET_DDL(类型,...)` (实测四类都可用, 均 `CREATE OR REPLACE` 幂等) , 排脚本末尾 (类别序 视图→函数→过程→触发器). **视图注入 `FORCE`** → 顺序无关 (真库验证: 依赖视图字母序在前也能建); 函数/过程/触发器独占行 `/` 终止; owner 剥离兼容**不带引号** `OWNER.` (大写名 GET_DDL 不加引号) 与 `"OWNER".` 两种 (`stripOwnerPrefix`). 仅整 schema 导出 (无 `-t`, 同序列) , 自动 (无 flag, 对齐 pg_dump 默认导全部). **未做**: `-t 单表`不带其视图/过程/触发器 (schema 级对象); 包/类型/同义词等其它对象类型.
- **可选 A**: `--dump --native` → 检测并 spawn `dexp` (装了工具时) , 纯参数转发; 未装则报清晰错误.

## 测试策略

- 纯函数 `toSqlLiteral` 全类型单测 (string 转义/NULL/date/blob hex/number 精度) .
- DDL 拼装/对象顺序: 用 mock 或对真库小样本断言关键片段.
- 真库 round-trip: `--dump` → 新 schema `-f` 回放 → 校验行数 + `\d` 结构一致 (类似已有 `\copy` round-trip 测法) .

## 真库验证结果与剩余边界

已验证 (v1):
- ✅ `SET_TRANSFORM_PARAM`: 本机 DM 仅 `STORAGE` 生效; `SEGMENT_ATTRIBUTES`/`SQLTERMINATOR`/`PRETTY`/`EMIT_SCHEMA` 报不支持 → 逐条 try/catch 跳过.
- ✅ `GET_DDL('TABLE')` 仍带 `"OWNER".` 前缀 (EMIT_SCHEMA 不支持) → "去 owner"(默认; `--owner` 关闭) 用文本剥离实现; 表 DDL CLOB 带 CRLF, 已归一为 LF.
- ✅ 列类型: 必须 `extendedMetaData:true` (见上文 ⚠) ; FLOAT 特殊值 NaN/Inf 在 SQL 无裸字面量 → 退化 NULL.
- ✅ round-trip: dump → 别 schema `-f` 回放, 行数 + 逐值 diff 一致 (bigint/FLOAT/中文/`[]` 文本均无损) .
- ✅ `--clean`/`--if-exists`/`--target-schema`: 本机 127 实测 **DM 支持 `DROP TABLE IF EXISTS`** (对不存在的表 0 行, 不报错, 非 Oracle 行为) ; `SET SCHEMA "X"` 头部注入生效, DROP+CREATE+INSERT 全落入目标 schema; `--clean` 二次回放幂等 (仍 6 行非 12) . (2026-06-23 round-trip, 名称已泛化: EXAMPLE.sample_table → 一次性 schema SAMPLE → 校验 + DROP 清理, 原表无扰动.)

已验证 (v2a):
- ✅ `GET_DDL('SEQUENCE')` / `GET_DDL('INDEX')` 可用 (INDEX 带 `CREATE OR REPLACE` + STORAGE 子句) .
- ❌ `GET_DDL('REF_CONSTRAINT')` "无效的对象类型"; `SET_TRANSFORM_PARAM('REF_CONSTRAINTS'/'CONSTRAINTS_AS_ALTER',...)` "非法的参数数据" - FK 延后改走拓扑排序 (见分期 v2a).
- ✅ FK 依赖可查 (`ALL_CONSTRAINTS` R 型自 join) ; `DROP TABLE/SEQUENCE IF EXISTS` 均可用; `--clean` 反序 DROP 不被 FK 阻塞.

已验证 (v2b-v3 / 2026-07-19 自动化复测):
- ✅ 用户 VIEW / FUNCTION / PROCEDURE / TRIGGER 的 `GET_DDL`、脚本输出与目标 schema 实际调用均成功.
- ✅ `ALL_INDEXES.GENERATED='N'` 只导出用户索引; PK/UNIQUE 背书与 `INDEX335555xx` 一类系统索引为 `Y`，集成测试逐名断言不出现在产物中.
- ✅ BIT 列统一写 `0/1`; INSERT 与 `--copy` 回放一致. BOOLEAN 可用于 `CAST` 表达式，但本机不支持 BOOLEAN 表列，故不属于可导出列类型.
- ✅ TIMESTAMP(6) 与 WITH TIME ZONE 走列级 STRING 精确取回; round-trip 保留 6 位小数秒和 `+08:00` 偏移.
- ✅ CSV 采用内联 `\copy ... from stdin csv`，不是目录束; 真回放覆盖中文、逗号/双引号、BLOB、BIT、TIMESTAMP(6)/时区，无相对路径问题.
- ✅ 集成测试密码符合严格复杂度规则; `beforeAll` 先清上次残留，`afterAll` 删除源/目标用户，真库复测后无测试 schema 残留.

剩余边界:
- 自定义类型/数组/空间类型不做通用字面量适配，TYPE DDL 也不在当前对象覆盖内；未知标量仅按字符串安全退化.
- 真·表级循环 FK 的 CREATE、identity 显式值、权限/包/类型/同义词仍未实现，见上文限制.

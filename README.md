# dmsql

达梦数据库命令行工具, 用法对齐 `psql`.

设计文档见 [`docs/design/`](docs/design/), 配置项完整参考见 [`docs/config/`](docs/config/).

## 安装

一键安装 (推荐, **copy-style 全局安装, 不软链当前仓库**) :

```bash
./install.sh           # 交互确认; 或 ./install.sh -y 免确认
```

脚本会 `npm install` → `npm pack` (触发 prepack 构建单文件) → `npm install -g` tarball,
并在 `~/.config/dmsql/config.json` 生成连接配置 (从 `config.example.json`) .

手动等价步骤:

```bash
npm install
npm pack                              # prepack 自动构建 dist/cli.js
npm install -g ./damengdb-dmsql-*.tgz  # 复制构建产物到全局; 命令为 dmsql
```

> 不要用 `npm link`, 那会软链到当前仓库源码. 包名 `@damengdb/dmsql`, 命令 `dmsql`.

## 用法 (M1)

```bash
dmsql -c "select * from dual"                     # 执行 SQL 后退出
dmsql -f script.sql                               # 执行脚本文件
echo "select 1" | dmsql                           # 管道 stdin
dmsql -U SYSDBA -h 127.0.0.1 -p 5236 -c "..."     # 显式连接参数
dmsql --service prod -c "..."                     # 使用命名 service
dmsql -c "select * from t" -o out.csv --csv -t    # 导出 CSV (无表头)
dmsql myschema -c "select 1"                      # 位置参数 [SCHEMA [USERNAME]] (等价 --schema/-U)
dmsql myschema SYSDBA -c "select 1"               # --schema/-U flag 优先于位置参数
dmsql --service prod -l                           # 列 schema 后退出 (DM 无独立 database, 等价 \dn)
dmsql --list-services                             # 列配置里的 service 后退出 (不连库, dmsql 特有)
dmsql --completion bash                            # 输出 bash 补全脚本后退出
```

### Shell 补全 (bash)

shell 层补全 (区别于 REPL 内的 Tab 补全): 在 shell 提示符下补全 flag 选项, 并尽量补可枚举的值 --
`--service <TAB>` 动态列出 config 里的 service 名 (回调 `--list-services`, 不连库), `-P <TAB>` 列 print 选项 key,
`-f`/`-o` 走文件名补全. flag 列表由程序自身导出, 随选项增减自动同步.

```bash
# 临时启用 (当前 shell)
source <(dmsql --completion bash)
# 永久安装 (任选其一)
dmsql --completion bash | sudo tee /usr/share/bash-completion/completions/dmsql >/dev/null
dmsql --completion bash >> ~/.bashrc        # 然后重开 shell 或 source ~/.bashrc
```

### ⚠️ V$ 动态视图与 `$`

`$` 在 shell 中是元字符. **双引号下 `$version` 会被当成变量展开**, 导致
`dmsql -c "select * from v$version"` 实际发送 `select * from v`, 报"无效的表或视图名[V]".

请使用单引号或转义:

```bash
dmsql -c 'select * from v$version'      # 推荐: 单引号
dmsql -c "select * from v\$version"     # 或: 转义 $
```

 (交互式 REPL (M3) 内输入不经 shell, 天然免疫此问题. )

## 连接配置

连接参数优先级 (高 → 低, 与 psql/libpq 一致): CLI flag (`-h`/`-p`/`-U`/`--schema`) > 显式选择的配置文件 service (`--service`) > `DM*` 环境变量 > 内置默认. 不带 `--service` 时不读取 `services`; 各字段独立解析.

> **DM 没有独立的 database**: DM 是 schema 级 (类 Oracle), 一个实例只有一个库. 故 psql 的 `-d`/`DBNAME` 概念在 dmsql 里归并为 **schema** -- 用 `--schema` (或位置参数). 为照顾 psql 习惯, `-d, --database` 仍可用, 但会告警并映射到 `--schema`.

环境变量: `DMHOST` `DMPORT` `DMUSER` `DMPASSWORD` `DMSCHEMA` (`DMDATABASE` 作为兼容回退映射到 schema).
终端字节编码默认 `utf8` (适配 Linux/mac/现代终端) ; Windows 老 cmd (GBK 代码页) 可用 `DMSQL_ENCODING=gb18030` 启动预置 (gb18030 是 GBK 超集, 不丢字; 其他 iconv-lite 支持的编码也可) , 或用 `\encoding [enc]` 查看/切换. **输出**与**非交互输入** (`-f` 脚本 / stdin 管道 / `\i` include) 均按此编码 -- 即 GBK 保存的 `.sql` 脚本设 `DMSQL_ENCODING=gb18030` 后可直接 `-f` 跑. 注: REPL **交互**输入受 Node readline 限制仍按 UTF-8 (要在 GBK 终端交互敲中文 SQL, 请改用 UTF-8 终端, 或把脚本存成 `.sql` 用 `-f`).

**密码 (对齐 psql) **: 不接受命令行明文密码. 解析顺序: `-W` 强制提示 > 显式 `--service` 的配置文件 password > `DMPASSWORD` 环境变量 > `~/.dmpass` 文件 > (TTY 下) 提示输入; `-w` 表示从不提示.

`~/.dmpass` (仿 psql `.pgpass`, 按 DM 去掉 database 段) : 每行 `host:port:user:password` (DM 无独立 database, 密码按用户认证, 与 schema 无关), 字段可用 `*`
通配, `\:` `\\` 转义, `#` 注释. 文件须 `chmod 600` (否则被忽略) . 可用 `DMPASSFILE` 改路径.

配置文件: 仅全局 `~/.config/dmsql/config.{yaml,yml,json}` (**优先 YAML**, `install.sh` 默认生成
`config.yaml`; 对齐 psql 的全局 `pg_service.conf`, 不做项目级向上查找) . service 只在 `--service <name>` 或 REPL `\cservice <name>` 显式选择时使用; 按项目覆盖也可用 `DM*` 环境变量 / direnv. REPL 启动脚本读取 `~/.dmsqlrc` 或 `$DMSQLRC`.

**支持的参数** (命名对齐 libpq/psql) : `services.<name>` 下的 `host` / `port` / `user` / `password`(可选, 建议改用 DMPASSWORD 或 .dmpass) /
`schema`(可选, 要连接的 schema; DM 无 `dbname` 字段). YAML 示例 (见 `config.example.yaml`) :

```yaml
services:
  local:
    host: 127.0.0.1
    port: 5236
    user: SYSDBA
    # password: SYSDBA   # 可选; 更安全用 DMPASSWORD / ~/.dmpass
    schema: ''           # 可选: 要连接的 schema (DM 无独立 database)
```

## 交互式 REPL (M3)

直接运行 `dmsql` (终端中, 无 `-c`/`-f`) 进入 psql 风格交互终端:

```
$ dmsql --service local
dmsql (0.1.0, server DM Database Server 64 V8)
Type "help" for help.
local=# select * from dual;
local=# select 1,           -- 多行: 未遇 ; 显示续行提示
local-#        2;
local=# \dt                 -- 元命令
local=# \x on               -- 扩展显示; \timing on 显示耗时
local=# \c sys              -- 切 schema(SET SCHEMA, 不重连)
local=# \cservice prod      -- 按配置 service 重连
local=# \dservice           -- 查看配置 service 详情
local=# \q
```

提示符末尾 `#` 表示超管 (SYSDBA), 普通用户为 `>` (对齐 psql) . REPL 启动即建连, 连不上直接报错退出.
`\password [user]` 交互改密 (隐藏输入, 不进历史/不上命令行) . Tab 补全覆盖元命令, 表名 (`\d` 后) , `\pset` 键与取值.
`\c [schema [用户 [主机 [端口]]]]` (对齐 psql) : 用户/主机不变→仅 `SET SCHEMA` (不重连/不要密码) ; 改用户/主机→重连 (密码: 同 host/port/user 复用 / `.dmpass` / 隐藏提示) ; `-` 保留当前字段. 切配置的 service 用 **`\cservice <service>`**, 查看 service 详情用 **`\dservice [service]`**.

特性: 多行累积 (`;` 结束) , Tab 补全 (关键字 / 表名 / 元命令 / 连接别名) ,
`~/.dmsql_history` 历史 (默认 500 条, `0`=不留历史, 对齐 psql `HISTSIZE`; `\set HISTSIZE` / `-v` / `history.size` 可调) , `\timing` / `\x` / `\pset` / `\c` / `\cservice` / `\i` / `\e`.
`\ef [func]` / `\ev [view]` 在 `$EDITOR` 里编辑函数/视图 (载入现有 DDL, 无参给骨架模板) , 存盘后执行 (对齐 psql; 与只读的 `\sf`/`\sv` 成对) .
通用元命令如 `\dservice` 可在 REPL 或 `-c` / `-f` 中使用.
DM 特化内省: `\db[+]` 表空间 (`DBA_TABLESPACES`/`DBA_DATA_FILES`) , `\dp`/`\z [pat]` 对象权限 (`DBA_TAB_PRIVS`) , `\dconfig [pat]` 服务器参数 (`V$PARAMETER`) .
DBA 排障: `\sessions[+]` 活动会话 (`V$SESSIONS`, `+` 附事务/登录/最近活动时间) , `\locks[+]` 锁与阻塞 (`V$LOCK`/`V$TRX`, 默认仅列争用锁滤掉读意向锁, `+` 显示全部并附表号/行号/线程) .
REPL 内输入不经 shell, `v$` 视图天然免疫 `$` 展开问题.

结果分页 (对齐 psql): 默认开, 接入 `$PAGER` (默认 `less -FSRX`, 不足一屏直出, 不清屏);
`\pset pager off` 关闭. `\o` 重定向与 `\watch` 期间不分页.
REPL 普通查询执行/取数期间按 `Ctrl-C` 会关闭当前连接来中断本次操作, 下一条 SQL 自动重连.

PL/SQL 块 (匿名 `BEGIN`/`DECLARE`, 或 `CREATE [OR REPLACE] PROCEDURE`/`FUNCTION`/`PACKAGE`/`TRIGGER`/`TYPE`)
内部的 `;` 不作语句终止, 以**独占一行的 `/`** 终止 (对齐 DM disql / sqlplus); `-c`/`-f`/管道同理:

```
local=# create or replace procedure p as
local-# begin
local-#   insert into t values (1);
local-# end;
local-# /                    -- 独占行 / 编译/执行该块
```

启动脚本 `~/.dmsqlrc` (或 `$DMSQLRC`, 对齐 `.psqlrc`): 进入 REPL 前逐条执行其中的 `\pset` / `\set` / `\timing` 等.

REPL 查询缓冲与会话命令:

```
local=# select * from t          -- 多行累积 (无分号)
local-# \p                       -- 显示当前查询缓冲
local-# \g                       -- 执行缓冲 (= 分号); \g file 写文件; \gx 扩展显示
local=# \r                       -- 清空缓冲
local=# \gexec                   -- 执行缓冲, 把结果每格当 SQL 顺序执行 (元编程)
local=# \gset                    -- 单行查询结果写入变量; \gdesc 查看结果列元数据
local=# \w buf.sql               -- 把查询缓冲写到文件; \s [file] 查看/保存命令历史
local=# \o out.txt               -- 重定向查询结果到文件; \o 无参回到 stdout
local=# \g |wc -l                -- \g/\o 支持 |cmd: 把结果 pipe 给 shell (less/jq/wc)
local=# \prompt 'name: ' n       -- 交互读一行入变量; \getenv n ENV / \setenv ENV val
local=# \watch 2                 -- 每 2 秒重跑上条查询 (Ctrl-C 停止)
local=# \! ls                    -- 执行 shell 命令; \cd 切目录
local=# \echo done               -- 写 stdout; \qecho 写查询输出 (受 \o 影响); \warn 写 stderr (均支持 -n 抑制换行)
```

脚本流程控制 `\if`/`\elif`/`\else`/`\endif` (脚本与 REPL 通用, 表达式经 `:var` 插值后按布尔解析):

```bash
dmsql -v prod=on -f deploy.sql      # 脚本里据变量选分支
```
```sql
\if :prod
  \echo deploying to prod
\elif :test
  \echo deploying to test
\else
  \echo deploying to dev
\endif
```

`\gexec` 用结果生成并执行 SQL (元编程), 例如批量建索引:

```sql
select 'create index ix_'||column_name||' on t('||column_name||')'
  from all_tab_columns where table_name='T'
\gexec
```

## 元命令 (对齐 psql)

反斜杠元命令在 `-c` / `-f` / 管道中均可用 (需置于独立行) :

```bash
dmsql -c '\dt'                # 列当前 schema 的表
dmsql -c '\dt sys.*'          # 列 SYS 下所有表 (schema.通配)
dmsql -c '\dt+'               # 表 + 注释; \dtS 跨所有 schema (含系统)
dmsql -c '\d users'           # 表/视图结构: 列 + 索引 + 主键 + 外键 + 检查约束 (空区块自动省略)
dmsql -c '\d user*'           # 通配: 逐个描述所有匹配的表/视图 (对齐 psql)
dmsql -c '\d+ users'          # 上 + 列注释
dmsql -c '\dn'                # schema · \du 用户 · \dv 视图 · \di 索引 · \df 函数 · \ds 序列
dmsql -c '\sv myview'         # 视图定义源码 · \sf myfunc 函数/过程源码
dmsql -c '\l'                 # 数据库 · \conninfo 连接信息 · \? 帮助
```

`\conninfo` / `\?` 无需连接数据库即可使用. 客户端命令 `\!` `\cd` `\echo` `\qecho` 在 `-c`/`-f` 下也可用;
查询缓冲类 (`\g` `\gx` `\p` `\r` `\o` `\watch`) 仅 REPL.

## 输出格式 (对齐 psql)

短 flag: `-A` (非对齐) , `-t` (仅数据行) , `-F` (非对齐分隔符) , `--csv`, `-o` (写文件) .

打印选项统一用 `-P key=val` (可重复) :

```bash
dmsql -c 'select 1' -P format=json          # aligned|force-aligned|wrapped|unaligned|csv|tsv|json
dmsql -c 'select 1' -P null=NULL            # NULL 显示串
dmsql -c 'select 1' -P fieldsep=,           # 非对齐字段分隔符
dmsql -c 'select 1' -P tuples_only=on       # 等价 -t
dmsql -c 'select ...' -P format=wrapped -P columns=80   # 超宽列折行至 80 列 (续行带 + 标记)
dmsql -c 'select ...' -P expanded=auto                  # 表宽超终端时自动转扩展显示 (\x auto)
```

优先级: `-P format=...` > `--csv` > `-A` > 默认 `aligned`.
终端显示时, 默认 `aligned` 若自然宽度超过目标宽度, 会自动改用 wrapped 换行显示完整内容; 列数太多导致 wrapped 最小宽度仍超标时自动改用 expanded. `-o`/管道默认不改写, 可显式 `-P columns=N` 触发换行.
要禁用这个 fallback, 使用 `-P format=force-aligned`.

表格边框/线条 (默认与 psql 一致) :

```bash
dmsql -c 'select 1'                              # 默认: border=1 ascii (psql 默认样式)
dmsql -c 'select 1' -P border=2                  # ASCII 外框 +---+
dmsql -c 'select 1' -P border=2 -P linestyle=unicode   # Unicode box ┌─┬─┐
```

## 导入导出 \copy (M4)

```bash
dmsql -c '\copy users to users.csv'                       # 表 → CSV
dmsql -c '\copy (select * from t where a=1) to t.tsv tsv' # 查询 → TSV
dmsql -c '\copy users from users.csv csv header'          # CSV → 表 (首行为列名)
dmsql -c '\copy users to stdout csv header' > users.csv   # 查询结果写 stdout
cat users.csv | dmsql -c '\copy users from stdin csv header'
dmsql -c "\copy t to t.txt csv null 'NULL' delimiter '|'" # NULL 占位 + 自定义分隔符
```

选项: `csv`/`tsv`, `header`, `null '<串>'` (导出写它/导入遇它转 NULL), `delimiter '<字符>'` (覆盖默认 `,`/`\t`). `to stdout` / `from stdin` 用于管道.

> `to stdout` 写"当前查询输出流": 默认即进程 stdout, 但若已用 `\o`/`-o` 重定向, 则随之写入该文件 (与普通查询结果一致); REPL 下 `from stdin` 被拒 (与 readline 输入冲突), 请改用文件.

## 逻辑导出 dmdump (对齐 pg_dump)

随包附带独立可执行 `dmdump` (与 `dmsql` 同包多 bin, 对齐 psql 世界的 `pg_dump`) -- 把表的结构 + 数据导成纯 `.sql`, 用 `dmsql -f` 回放重建, 零外部依赖 (不需要 DM 客户端的 `dexp`/`dimp`).

```bash
dmdump --service prod                       # 当前/指定 schema 全部表 (DDL+数据) → stdout
dmdump --service prod -t patrol_point       # 单表
dmdump --service prod -t 'patrol_*'         # 通配 (* → %, ? → _)
dmdump --service prod -n APP -N SYS%        # include/exclude schema (可重复)
dmdump --service prod --schema-only         # 仅 DDL
dmdump --service prod --data-only           # 仅数据 (逐行 INSERT)
dmdump --service prod --target-schema DEV   # 脚本头注入 SET SCHEMA "DEV"
dmdump --service prod -c --if-exists        # 回放前 DROP ... IF EXISTS (反序, 子表先)
dmdump --service prod --if-not-exists       # CREATE TABLE/SEQUENCE IF NOT EXISTS (幂等建)
dmdump --service prod --disable-fk          # 数据前 DISABLE FK, 数据后 ENABLE (循环/自引用 FK)
dmdump --service prod --copy                # 数据用 \copy from stdin csv (回放更快/更小)
dmdump --service prod -f backup.sql         # 写文件 (-f 是输出文件)

dmsql  --service dev -f backup.sql          # 回放 (无 dmrestore)
```

- 连接 flag 与位置参数复用 `dmsql` (`-h -p -U -W -w --schema --service` + `[schema] [username]`); 密码同样绝不上命令行.
- 对象选择 `-n`/`-N`/`-t`/`-T` (均可重复, 通配; `-t` 支持 `owner.name`); 内容 `--schema-only`/`--data-only`/`-c|--clean`(+`--if-exists`)/`--if-not-exists`/`--disable-fk`/`--copy`/`--owner`/`--target-schema`; 输出 `-f`/`-F plain`/`-v`. 完整清单: `dmdump -?`.
- **owner**: 默认去掉 owner 限定 (利于迁移, 对齐 `pg_dump --no-owner` 精神); 用 `--owner` 保留 `"OWNER"."TABLE"`.
- **dump 默认可配**: config.yaml 顶层 `dump:` (全局) 或 `services.<name>.dump:` (per-service 覆盖) 可设 `owner`/`clean`/`ifExists`/`ifNotExists`/`disableFk`/`copy`/`targetSchema` 默认; 优先级 **CLI flag > service.dump > 全局 dump > 内置默认**, 本次想关掉用 `--no-clean`/`--no-owner`/`--no-if-exists`/`--no-if-not-exists`/`--no-disable-fk`/`--no-copy`. 对象选择与 schema-only/data-only 仍每次指定 (对齐 pg_dump).
- **`--disable-fk`**: 数据前 `ALTER TABLE ... DISABLE CONSTRAINT`, 数据后 `ENABLE` (ENABLE 会重校验). 用于**循环 FK** (A↔B) 与**自引用行序** (子行物理序在父行前) 拓扑排序覆盖不了的情况; 默认关.
- **`--copy`**: 数据用 `\copy <表> (列) from stdin csv` + 内联 CSV + `\.` (对齐 pg_dump 的 COPY, 单文件, 回放更快/更小) 取代逐行 INSERT; 默认关. 值按列类型转 CSV 文本 (日期/时间戳 ISO, BLOB hex, NULL→`\N`), 回放靠 DM 字符串 bind 隐式转换. **限制**: 文本字段含独占一行的 `\.` 或字面值 `\N` 会与 COPY 协议冲突 (极罕见; 此类数据用默认 INSERT).
- 字面量按列类型精确转义 (数值不加引号 / 字符引号 / `TO_DATE`·`TO_TIMESTAMP` / `HEXTORAW`).
- 脚本头**仅注释 + 可选 `SET SCHEMA`** (无 `\set`/无时间戳 → 纯 SQL 最可移植, 同输入同输出便于 diff); 回放要"遇错即停"加 `dmsql -v ON_ERROR_STOP=on -f`.
- 注意 **DM 的 DDL 自动提交**: 含 DDL 的回放无法整体回滚; 仅 `--data-only` 进已存在的表才能配 `dmsql -1` 原子.
- 整 schema 导出 (自动, 对齐 pg_dump 导全部): 序列 + 表按 FK 依赖**拓扑排序** (父先建先灌) + **用户索引** (`GENERATED='N'`) + **视图/函数/过程/触发器** (`GET_DDL`, 视图注 `FORCE` 顺序无关, PL/SQL 独占 `/` 终止, 末尾建). 详见 [设计文档](docs/design/06-logical-dump.md).

## 单事务 -1 (M4)

```bash
dmsql -1 -f migrate.sql      # 全部语句包在一个事务: 成功提交, 任一失败则整体回滚 (隐含首错即停)
```

## 脚本化: 变量传参与错误控制

```bash
dmsql -v env=prod -f deploy.sql                     # 命令行传变量, 脚本里用 :env / :'env' 引用
dmsql -v ON_ERROR_STOP=on -f migrate.sql            # 出错即停 (默认出错继续, 对齐 psql)
dmsql -e -f script.sql                              # 执行时回显发往服务器的 SQL (走 stderr)
dmsql -E -c '\dt'                                   # 回显 \d* 生成的字典 SQL (学习/调试)
```

**控制变量** (`-v`/`--set` 或 REPL 里 `\set` 设置, 对齐 psql):

| 变量            | 取值                    | 作用 |
|-----------------|-------------------------|------|
| `ON_ERROR_STOP` | `on`/`off` (默认 `off`) | `on` 首错即停; **默认出错继续** (退出码仍为 1). `-1` 隐含 `on` |
| `ECHO`          | `queries`/`all`         | 回显发往服务器的 SQL (= `-e`) |
| `ECHO_HIDDEN`   | `on`                    | 回显反斜杠命令生成的字典 SQL (= `-E`) |

> 回显一律走 **stderr**, 保持 stdout / `-o` 只有数据.

## 变量 `\set` (M5-a)

psql 风格变量, REPL 与 `-c`/`-f` 通用. `\set` 是元命令, 只改本地状态, **绝不送数据库**.
命令行用 `-v NAME=VALUE` (别名 `--set`) 预置, 优先级高于自动变量.

```bash
dmsql --service local -c '\set q hello' -c "select :'q' from dual"   # 字符串字面量: 'hello'
```

REPL 内:

```
local=> \set q hello
local=> select :'q' from dual;        -- :'q'  → 'hello' (SQL 字符串字面量)
local=> select :q from dual;          -- :q    → hello (原样文本)
local=> select :"USER" from dual;     -- :"USER" → "SYSDBA" (标识符; 取自动变量)
local=> \set                          -- 列举所有变量
local=> \unset q
```

三种形式:

| 写法      | 含义                                       |
|-----------|--------------------------------------------|
| `:name`   | 原样文本替换 (未定义则原样保留)            |
| `:'name'` | 包成 SQL 字符串字面量 (内嵌 `'` 双写转义)  |
| `:"name"` | 包成 SQL 标识符 (内嵌 `"` 双写转义)        |

自动变量 (连接即种, `\c` 切换后重种) : `USER` `HOST` `PORT` `SCHEMA` (`DBNAME` 为 `SCHEMA` 的兼容别名, 值相同, 便于 psql 脚本移植).

插值在语句切分**之后**进行 (按 `;` 拆好再替换) , 因此变量值里的 `;` 不会改写语句边界;
替换是 lexer-aware 的, 跳过单/双引号串与注释 (串/注释内的 `:x` 不替换) .

> ⚠️ DM (Oracle 系) 也用 `:name`/`:1` 作为绑定参数占位符, 与 psql 的 `:name` 变量语法冲突.
> 本工具当前未启用绑定参数, 未定义的 `:name` 会原样透传; 仅当存在同名变量时变量才生效.
> 用 `:'name'`/`:"name"` 可避免歧义. `LAST_ERROR`, `\echo`/`\if` 等留待后续.

## 单文件可执行 (实验性)

```bash
npm run package:sea          # 生成 dist/dmsql (基于 Node SEA, 需在目标平台本机构建)
```

## 开发

```bash
npm run dev -- -c "select 1"   # tsx 直接跑源码
npm run typecheck
npm test
```

## 路线图

M1 非交互核心 ✓ · M2 元命令(`\d*`)+pager · M3 REPL · M4 `\copy`/打包 · M5-a `\set` 变量. 详见
[`docs/design/05-roadmap.md`](docs/design/05-roadmap.md).

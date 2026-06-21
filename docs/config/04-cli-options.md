# CLI 选项 (CLI options)

二进制 `dmsql`. flag 命名尽量与 psql 同名同义. 完整定义见
[`src/cli.ts`](../../src/cli.ts).


## 连接

| flag                      | 说明 |
|---------------------------|------|
| `-h, --host <host>`       | 主机 (内置默认 `127.0.0.1`) |
| `-p, --port <port>`       | 端口 1-65535 (内置默认 `5236`) |
| `-U, --username <user>`   | 用户名 (内置默认 `SYSDBA`) |
| `--schema <schema>`       | 要连接的 schema; DM 无独立 database |
| `-d, --database <schema>` | psql 兼容别名; **告警**并映射到 `--schema` |
| `-C, --service <name>`    | 用配置文件的命名 service; 对齐 `pg_service.conf` |
| `-W, --password`          | 强制提示输入密码; 见 [03-passwords.md](03-passwords.md) |
| `-w, --no-password`       | 从不提示密码 |


## 位置参数 (positional)

对齐 psql `[DBNAME [USERNAME]]`, 但 DM 无独立 database, 首参即 **schema** `[SCHEMA [USERNAME]]`:

```bash
dmsql myschema            # 等价 --schema myschema
dmsql myschema SYSDBA     # 等价 --schema myschema -U SYSDBA
```

schema 来源优先级: `--schema` flag > `-d/--database` (兼容, 告警) > 位置参数 >
显式 `-C` 选择的配置文件 service > `DM*` 环境变量 > 内置默认 (各字段独立解析). `-U` flag 同理优先于位置参数.


## 执行

| flag                          | 说明 |
|-------------------------------|------|
| `-c, --command <sql>`         | 执行 SQL 后退出, 可重复 (`;` 分隔多条) |
| `-f, --file <path>`           | 执行脚本文件, 可重复 |
| `-1, --single-transaction`    | 把所有语句包进一个事务 (隐含首错即停) |
| `-v, --variable <name=value>` | 设变量 (同 `\set`), 可重复; `--set` 为别名; 脚本里用 `:name` 引用 |
| `-e, --echo-queries`          | 回显发往服务器的 SQL (置 `ECHO=queries`) |
| `-E, --echo-hidden`           | 回显反斜杠命令生成的字典 SQL (置 `ECHO_HIDDEN=on`) |
| `-l, --list`                  | 列 schema (DM 无独立 database; 等价 `\dn`) 后退出; 尊重 `-P`/`--csv` 等输出格式 |
| `--list-services`             | 列配置文件里的 service (不连库/不需密码) 后退出 (dmsql 特有) |
| (管道)                        | 无 `-c/-f` 且 stdin 非 TTY 时从 stdin 读 |
| 无输入 + TTY                  | 进入交互式 REPL |

> 回显 (`-e`/`-E`) 走 **stderr**, 保持 stdout / `-o` 只有数据.


## 控制变量 (control variables)

用 `-v`/`--set` 或 REPL 里 `\set` 设置, 影响执行行为 (对齐 psql):

| 变量            | 取值                    | 作用 |
|-----------------|-------------------------|------|
| `ON_ERROR_STOP` | `on`/`off` (默认 `off`) | `on` 时首条出错即停 (退出码 1); **默认出错继续** (对齐 psql). `-1` 单事务隐含 `on` |
| `ECHO`          | `queries`/`all`/`none`  | `queries`/`all` 回显发往服务器的 SQL |
| `ECHO_HIDDEN`   | `on`/`off`              | 回显 `\d*` 等元命令生成的字典 SQL |


## 输出

| flag                        | 说明 |
|-----------------------------|------|
| `-A, --no-align`            | 非对齐输出; 等价 `format=unaligned` |
| `-t, --tuples-only`         | 只输出数据行, 无表头 / 页脚 |
| `-F, --field-separator <s>` | 非对齐模式字段分隔符; 默认 `|` |
| `--csv`                     | CSV 输出; 等价 `format=csv` |
| `-P, --pset key=val`        | 输出参数, 可重复 | 见下 |
| `-o, --output <file>`       | 结果写文件 |
| `-q, --quiet`               | 静默 (不打印"行受影响"等) |
| `--verbose`                 | 打印 errCode / stack; 本工具扩展 |
| `--no-color`                | 禁用颜色; 非 TTY 自动禁用 |
| `-V, --version`             | 显示版本 |

输出格式优先级: `-P format=... > --csv > -A > 默认 aligned`.


## `-P` / `\pset` 输出参数

`-P key=val` (非交互, 可重复) ; REPL 内用 `\pset key [val]` (无 `=`, 布尔项无值即 toggle / 查看) .

| key           | 取值                                 | 默认      | 说明 |
|---------------|--------------------------------------|-----------|------|
| `format`      | `aligned\|wrapped\|unaligned\|csv\|tsv\|json` | `aligned` | 输出格式 (`tsv`/`json` 为本工具扩展) |
| `columns`     | 非负整数                             | `0` (自动) | `wrapped` 目标宽度; `0`=终端宽 (非 TTY 回退 80) |
| `null`        | 任意串                               | 空        | NULL 显示串 |
| `fieldsep`    | 任意串                               | `|`       | 非对齐字段分隔符 |
| `tuples_only` | `on\|off` (简写 `t`)                 | `off`     | 只输出数据行 |
| `border`      | `0\|1\|2`                            | `1`       | 边框: 0 无 / 1 内分隔 / 2 外框 |
| `linestyle`   | `ascii\|unicode`                     | `ascii`   | `unicode` 用 `─ │ ┼` 制表符 |
| `expanded`    | `on\|off\|auto` (简写 `x`)           | `off`     | 扩展显示: 每列一行; `auto` 表宽超目标时才转扩展 (对齐 psql `\x auto`) |
| `pager`       | `on\|off`                            | `on`      | 结果接入 `$PAGER` (默认 `less -FSRX`) ; `-P` (非交互) 与 REPL `\pset pager` 均支持 |

> `-P` (非交互) 与 REPL `\pset` 现已支持全部 9 项 (含 `columns`/`pager`) . REPL 内分页: 结果先渲染到临时文件再交
> `$PAGER` 打开 (文件作参数, 键盘归 pager, 不与 readline 抢 stdin; 同步执行, 与 `\e`/`\!` 一致) ;
> `less -F` 内容不足一屏直出, `-X` 不清屏. `\o` 重定向与 `\watch` 期间不分页.
> 源码: CLI 在 [`src/cli.ts`](../../src/cli.ts), REPL `\pset` 在 [`src/repl/pset.ts`](../../src/repl/pset.ts), 分页在 [`src/repl/shell.ts`](../../src/repl/shell.ts).

布尔项 (`tuples_only`/`expanded`/`pager`) : `on|true|1|yes` (大小写不敏感) 视为开, 其余视为关.

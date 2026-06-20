# CLI 表面 (对齐 psql)

二进制名 `dmsql`. 全局 flag 尽量与 psql 同名同义.

## 连接 flag

| psql                     | dmsql                             | 说明 |
|--------------------------|-----------------------------------|------|
| `-h, --host`             | `-h, --host`                      | 主机 (内置默认 `127.0.0.1`) |
| `-p, --port`             | `-p, --port`                      | 端口 1-65535 (内置默认 `5236`) |
| `-U, --username`         | `-U, --username`                  | 用户名 (内置默认 `SYSDBA`) |
| `-W, --password`         | `-W, --password`                  | 强制提示输入密码 (psql 风格: 不在命令行传明文密码)  |
| `-w, --no-password`      | `-w, --no-password`               | 从不提示输入密码 |
| `-d, --dbname`           | `--schema`                        | DM 无独立 database, 故用 `--schema` 指定要连接的 schema |
| `-d, --dbname` (兼容)    | `-d, --database`                  | psql 兼容别名: **告警**并映射到 `--schema` |
| `service=` / `PGSERVICE` | `-C, --service <name>`            | 用配置文件里的命名 service (对齐 `pg_service.conf`)  |

> **密码 (对齐 psql) **: 不提供命令行明文密码 flag. 解析顺序: `-W` 强制提示 > 配置文件 password > `DMPASSWORD` 环境变量 > `~/.dmpass` >  (TTY 下) 提示输入 (隐藏回显) ; `-w` 从不提示. 与其它字段及 libpq 一致 (配置文件覆盖环境变量) .


## 执行 flag (非交互核心, M1 已实现)

| psql                       | dmsql                      | 说明                                      |
|----------------------------|----------------------------|-------------------------------------------|
| `-c, --command <sql>`      | `-c, --command <sql>`      | 执行 SQL (可多条 `;` 分隔) 后退出, 可重复 |
| `-f, --file <path>`        | `-f, --file <path>`        | 执行 SQL 脚本文件, 可重复                 |
|  (管道)                    | `echo "SQL" \| dmsql`      | 无 `-c/-f` 且 stdin 非 TTY 时从 stdin 读  |
| `-1, --single-transaction` | `-1, --single-transaction` | `-f` 整体包一个事务 (M4); 隐含首错即停    |
| `-v, --variable NAME=VAL`  | `-v, --variable` / `--set` | 设变量 (同 `\set`), `:name` 引用; 含控制变量 ON_ERROR_STOP / ECHO / ECHO_HIDDEN |
| `-e, --echo-queries`       | `-e, --echo-queries`       | 回显发往服务器的 SQL (置 `ECHO=queries`)  |
| `-E, --echo-hidden`        | `-E, --echo-hidden`        | 回显反斜杠命令生成的字典 SQL (置 `ECHO_HIDDEN`) |
| `-l, --list`               | `-l, --list`               | 列 schema 后退出 (DM 无独立 database, 等价 `\dn`) |
| `service=` 无对应          | `--list-services`          | 列配置文件里的 service 后退出 (dmsql 特有) |

> 错误处理对齐 psql: **默认出错继续** (退出码仍为 1); `-v ON_ERROR_STOP=on` 或 `-1` 时首错即停. 回显走 stderr, 保持 stdout 只有数据.


## 输出 flag (对齐 psql)

| psql                        | dmsql                       | 说明 |
|-----------------------------|-----------------------------|------|
| `-A, --no-align`            | `-A, --no-align`            | 非对齐输出 |
| `-t, --tuples-only`         | `-t, --tuples-only`         | 只输出数据行, 无表头/页脚 |
| `-F, --field-separator <s>` | `-F, --field-separator <s>` | 非对齐模式字段分隔符 (默认 `\|`)  |
| `--csv`                     | `--csv`                     | CSV 输出 |
| `-P, --pset key=val`        | `-P, --pset key=val`        | 输出参数, 可重复. 支持 `format` / `columns` / `null` / `fieldsep` / `tuples_only` / `border` / `linestyle` / `expanded` / `pager` (详见 [04-cli-options](../config/04-cli-options.md)) |
| `-o, --output <file>`       | `-o, --output <file>`       | 结果写文件 |
| `-q, --quiet`               | `-q, --quiet`               | 静默 (不打印"行受影响"等提示)  |
| -                           | `--verbose`                 | 打印 errCode, stack 等调试信息 (本工具扩展)  |
| `--no-psqlrc`               | `--no-color`                | 禁用颜色 (非 TTY 自动禁用)  |

> 不再提供非 psql 的 `--format` / `--json` / `--null`, 统一通过 `-P` 设置:
> `-P format=aligned\|wrapped\|unaligned\|csv\|tsv\|json` (`tsv`/`json` 为本工具对 psql 的扩展取值; `wrapped` 配 `-P columns=N` 折行) ,
> `-P null=<str>`, `-P fieldsep=<str>`, `-P tuples_only=on`.
> 优先级: `-P format=...` > `--csv` > `-A` > 默认 `aligned`.


## 连接环境变量 (对齐 psql `PG*`, 前缀改 `DM`)

`DMHOST` `DMPORT` `DMUSER` `DMPASSWORD` `DMSCHEMA` (`DMDATABASE` 作为兼容回退映射到 schema).

**解析优先级 (高 → 低, 与 psql/libpq 一致) **: CLI flag > 配置文件 service (`-C` 选中的或 `defaultService`) > `DM*` 环境变量 > 内置默认 (配置文件覆盖环境变量, 命令行覆盖一切; 各字段独立解析) .


## 非交互执行流 (M1)

```
dmsql -c "select * from dual"                # 执行后退出
dmsql -f script.sql                          # 执行文件
echo "select 1" | dmsql                      # 管道 stdin
dmsql -c "select * from t" -o out.csv --csv -t   # 导出 CSV, 无表头
dmsql -U SYSDBA -h 127.0.0.1 -p 5236 -c "..."    # 显式连接
dmsql -C prod -c "..."                       # 命名连接
dmsql myschema SYSDBA -c "..."               # 位置参数 [SCHEMA [USERNAME]] (--schema/-U 优先)
```

流程: 解析 flag → 合并连接配置 → 建连 (可选 `SET SCHEMA`) → `sql-splitter` 拆语句 →
逐条 `query-engine` 执行 → `render` 输出 (非 TTY 自动关 pager/颜色) →
退出码 (任一语句失败 → 非 0) .

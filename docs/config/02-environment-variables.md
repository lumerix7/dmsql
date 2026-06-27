# 环境变量 (environment variables)

## `DM*` 连接变量

对齐 psql 的 `PG*`, 前缀改 `DM`:

| 变量         | 对应字段   | 说明 |
|--------------|------------|------|
| `DMHOST`     | `host`     | 数据库主机 |
| `DMPORT`     | `port`     | 端口 (解析为整数; 非数字则忽略) |
| `DMUSER`     | `user`     | 用户名 |
| `DMPASSWORD` | `password` | 密码 (见 [03-passwords.md](03-passwords.md) ) |
| `DMSCHEMA`   | `schema`   | 要连接的 schema |
| `DMDATABASE` | `schema`   | psql 习惯兼容回退 (DM 无独立 database, 归并到 schema; `DMSCHEMA` 优先) |

优先级低于 CLI flag 与显式选择的配置文件 service:

```
CLI flag > service > DM* > 内置默认
```

各字段独立解析. **显式 `--service` / `\cservice` 选择的 service 覆盖环境变量** -- 当某 service 的对应字段非空时, 覆盖该 `DM*` 变量.

### 示例

```bash
export DMHOST=db.example.com DMPORT=5236 DMUSER=EXAMPLE
dmsql -c 'select * from dual'   # 用环境变量连接

DMSCHEMA=EXAMPLE dmsql -c '...'  # 单次连接到 schema EXAMPLE
```

## 路径类变量

| 变量              | 默认        | 作用 |
|-------------------|-------------|------|
| `XDG_CONFIG_HOME` | `~/.config` | 配置文件目录前缀, 配置在 `$XDG_CONFIG_HOME/dmsql/config.*` |
| `DMPASSFILE`      | `~/.dmpass` | 密码文件路径 (见 [03-passwords.md](03-passwords.md) ) |

> REPL 历史写在 `~/.dmsql_history`; 保留条数对齐 psql `HISTSIZE` (默认 500, `0`=不留历史), 可用 `\set HISTSIZE` / `-v HISTSIZE=` / 配置文件 `history.size` 调整 (见 [01-config-file.md](01-config-file.md) ).

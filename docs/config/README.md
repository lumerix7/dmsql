# 配置参考 (Configuration Reference)

`dmsql` 的连接配置分四层, 按优先级从高到低, **各字段独立解析** (对齐 psql/libpq) :

1. **CLI flag** -- `-h`/`-p`/`-U`/`-d`/`-S`/`--service`/`-W`/`-w` 等 (见 [04-cli-options.md](04-cli-options.md) )
2. **配置文件 service** -- CLI `--service` 或 REPL `\cservice` 显式选中的 service (见 [01-config-file.md](01-config-file.md) )
3. **环境变量 `DM*`** -- `DMHOST`/`DMPORT`/...  (见 [02-environment-variables.md](02-environment-variables.md) )
4. **内置默认** -- `host=127.0.0.1` `port=5236` `user=SYSDBA`

> 核心规则: **命令行覆盖一切; 显式 `--service` / `\cservice` 选择的 service 覆盖环境变量; 各字段独立解析. **
> 即 `-h` 只覆盖 host, 其余字段 (port/user/... ) 仍回退到显式 service / 环境变量.

密码另有独立的解析链 (`-W` / `DMPASSWORD` / `~/.dmpass`) , 见 [03-passwords.md](03-passwords.md).


## 目录

- [01-config-file.md](01-config-file.md) -- 配置文件 `~/.config/dmsql/config.{yaml,yml,json}` 完整 schema
- [02-environment-variables.md](02-environment-variables.md) -- `DM*` / `XDG_CONFIG_HOME` / `DMPASSFILE`
- [03-passwords.md](03-passwords.md) -- 密码解析顺序 + `~/.dmpass` 格式
- [04-cli-options.md](04-cli-options.md) -- 全部 CLI flag + `-P`/`\pset` 输出参数

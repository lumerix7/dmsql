# 配置文件 (config file)

对齐 psql 的全局 `pg_service.conf`: **只读全局配置, 不做项目级向上查找**.
按项目覆盖请用 `-C` service / `DM*` 环境变量 / direnv.


## 路径

配置目录: `$XDG_CONFIG_HOME/dmsql`, 未设 `XDG_CONFIG_HOME` 时回退 `~/.config/dmsql`.

候选文件, **按顺序取第一个存在的, YAML 优先**:

1. `config.yaml`
2. `config.yml`
3. `config.json`

文件不存在或解析失败则静默跳过, 回退到环境变量 / 默认值. 源码见
[`src/config/config-manager.ts`](../../src/config/config-manager.ts).


## 字段 schema

顶层:

| 字段             | 类型                      | 说明 |
|------------------|---------------------------|------|
| `defaultService` | `string`                  | 不带 `-C` 时使用的 service 名 |
| `services`       | `Record<string, Service>` | 命名 service 字典, 用 `-C <name>` 选择 |
| `history`        | `History`                 | REPL 历史设置 (见下, 可选) |

`Service` 字段 (全部可选, 命名对齐 libpq/psql) :

| 字段       | 类型     | 默认        | 说明 |
|------------|----------|-------------|------|
| `host`     | `string` | `127.0.0.1` | 数据库主机 |
| `port`     | `number` | `5236`      | 端口 |
| `user`     | `string` | `SYSDBA`    | 用户名 |
| `password` | `string` | -           | 明文密码 (可选, **不建议写**) |
| `schema`   | `string` | -           | 要连接的 schema (可选; DM 无独立 database, 故无 `dbname` 字段) |

> `password` 写在配置文件里是明文存储. 更安全的做法见
> [03-passwords.md](03-passwords.md) (`DMPASSWORD` / `~/.dmpass`).

`History` 字段 (可选, 对齐 psql `HISTSIZE`) :

| 字段   | 类型     | 默认  | 说明 |
|--------|----------|-------|------|
| `size` | `number` | `500` | REPL 历史保留条数 (非负整数, `0`=不留历史); 亦可 `\set HISTSIZE` / `-v HISTSIZE=` 覆盖, 优先级见下 |


## 解析规则

每个字段独立解析, 优先级: `CLI flag > service(-C/defaultService) > DM* 环境变量 > 内置默认`.

- 不提供 `-C` 且 `defaultService` 未配置或其 service 不存在: 该字段回退到环境变量与默认值, **不报错**.
- `-C <name>` 指定的 service 不存在: **报错** `service "<name>" not found`.

`history.size` 优先级 (高 → 低) : REPL `\set HISTSIZE` > `-v HISTSIZE=` > 配置文件 `history.size` > 内置默认 `500`.
非法值 (0 / 负 / 非数字) 一律回退 `500`.


## 完整示例

YAML (`config.yaml`, 推荐, 可写注释) :

```yaml
defaultService: local

services:
  local:
    host: 127.0.0.1
    port: 5236
    user: SYSDBA
    schema: ''        # 可选: 要连接的 schema (DM 无独立 database)

  prod:
    host: 10.0.0.10
    port: 5236
    user: APP
    schema: APP

# 可选: REPL 历史保留条数 (默认 500; 对齐 psql HISTSIZE, 亦可 \set HISTSIZE / -v HISTSIZE=)
history:
  size: 500
```

JSON (`config.json`) :

```json
{
  "defaultService": "local",
  "services": {
    "local": {
      "host": "127.0.0.1",
      "port": 5236,
      "user": "SYSDBA",
      "schema": ""
    }
  },
  "history": { "size": 500 }
}
```

仓库根目录的 [`config.example.yaml`](../../config.example.yaml) /
[`config.example.json`](../../config.example.json) 可作模板.
`install.sh` 在既无 `config.yaml` 也无 `config.json` 时, 默认拷贝
`config.example.yaml` 生成 `~/.config/dmsql/config.yaml`.


## 不支持 / 留待将来

- 项目级配置文件向上查找 (不做) .
- `.dmsqlrc` 启动脚本 (对齐 `.psqlrc`, 当前不读取) .

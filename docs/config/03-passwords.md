# 密码 (passwords)

对齐 psql: **不接受命令行明文密码**. 按以下顺序解析 (取第一个命中) :

1. `-W` / `--password` -- 强制提示输入 (忽略其它来源) .
2. 显式 `--service` / `\cservice` 选择的配置文件 service 的 `password` 字段.
3. `DMPASSWORD` 环境变量.
4. `~/.dmpass` 文件 (见下) .
5. TTY 下交互式提示输入 (隐藏回显) .

`-w` / `--no-password`: **从不提示**; 若前述来源都没解析到密码, 则不带密码尝试连接.


## `~/.dmpass` 格式

对齐 psql 的 `.pgpass`. 源码见 [`src/util/dmpass.ts`](../../src/util/dmpass.ts).

- 路径: `~/.dmpass`, 可用 `DMPASSFILE` 覆盖.
- 权限: **对 group/other 不可访问** (如 `chmod 600`) , 否则整文件被忽略并打印警告.
- 每行: `host:port:user:password` (比 psql `.pgpass` 少 database 段: DM 无独立 database, 且密码按用户认证, 与 schema 无关).
- 字段可用 `*` 通配 (匹配任意) ; `:` 用 `\:` 转义, `\` 用 `\\` 转义.
- `#` 开头为注释, 空行忽略.
- 取**第一个**同时匹配 host/port/user 的行.

示例:

```
# host:port:user:password
127.0.0.1:5236:SYSDBA:<password>
db.example.com:5236:EXAMPLE:<password>
*:5236:*:<password>
```

匹配依据是当前解析出的连接参数 (CLI flag 或 `--service` 选中的 service) .


## 选哪种

| 场景       | 推荐                                      |
|------------|-------------------------------------------|
| 个人开发机 | `~/.dmpass` (`chmod 600`) 或 `DMPASSWORD` |
| CI / 容器  | `DMPASSWORD` 环境变量 (从 secret 注入)    |
| 临时调试   | `-W` 手动输入                             |
| 绝不传密码 | `-w` (让驱动 / 服务端决定)                |

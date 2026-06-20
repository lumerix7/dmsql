# `v$version` 查不出来的根因与根治

本项目的起因问题。

## 现象

```
$ dmsql -c "select * from v$version"   # 双引号下 $version 被 shell 展开
✖ 查询失败
错误: [-2106] 第1 行附近出现错误: 无效的表或视图名[V]
```

## 根因：shell 变量展开，不是代码 bug

双引号下 bash 把 `$version` 当环境变量展开。该变量未定义 → 空串，于是实际发送给数据库的是：

```
select * from v        ←  所以报 "无效的表或视图名[V]"，正好是 v 这个表名
```

实测对比：

```
double-quoted: [select * from v<空>]      # $version 被吃掉
single-quoted: [select * from v$version]  # 完整保留
```

DM/Oracle 系动态性能视图全是 `V$xxx` / `GV$xxx` / `X$xxx`，而 `$` 在所有 shell 里都是元字符，这是高频踩坑点。

## 三层根治

1. **REPL 内（推荐入口）**：输入不经过 shell，`v$version` 原样发送，天然免疫。
2. **error-mapper**：捕获 `-2106` 且原文为可能被吃掉 `$` 的裸 `v`/`gv`/`x` 名时，提示
   「检测到可能的 `V$` 动态视图被 shell 吃掉了 `$`，请用单引号 `'...'`，或在 `dmsql`（REPL）中执行」。
3. **文档**：所有 `V$/X$` 示例统一用单引号；README 显著说明 `$` 转义规则：

   ```
   dmsql -c 'select * from v$version'     # 推荐：单引号
   dmsql -c "select * from v\$version"    # 或：转义 $
   ```

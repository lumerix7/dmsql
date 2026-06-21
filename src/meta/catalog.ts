/**
 * 元命令 → DM 数据字典 SQL 构造
 *
 * DM 兼容 Oracle 数据字典 (ALL_ / DBA_ / V$ 系列) . 标识符默认大写.
 */

/** 解析 pattern: 支持 schema.name, 通配 * → %, ? → _ */
export interface Pattern {
  owner: string;
  /** 用于 LIKE 的名字模式 (已大写) ; 无通配时即精确匹配 */
  like: string;
  /** 是否提供了名字部分 */
  hasName: boolean;
}

export function parsePattern(arg: string | undefined, defaultOwner: string): Pattern {
  const a = (arg ?? '').trim();
  if (!a) {
    return { owner: defaultOwner.toUpperCase(), like: '%', hasName: false };
  }
  const dot = a.indexOf('.');
  if (dot >= 0) {
    return {
      owner: toLike(a.slice(0, dot)),
      like: toLike(a.slice(dot + 1)) || '%',
      hasName: true,
    };
  }
  return { owner: defaultOwner.toUpperCase(), like: toLike(a), hasName: true };
}

/** 通配转换 + 大写; 同时转义 SQL 字符串字面量的单引号 */
function toLike(s: string): string {
  return s.replace(/\*/g, '%').replace(/\?/g, '_').toUpperCase().replace(/'/g, "''");
}

function lit(s: string): string {
  return s.toUpperCase().replace(/'/g, "''");
}

/** \l 列数据库 */
export function listDatabases(): string {
  return `SELECT NAME AS "Name" FROM V$DATABASE`;
}

/** \dn 列 schema */
export function listSchemas(): string {
  return `SELECT USERNAME AS "Name" FROM ALL_USERS ORDER BY USERNAME`;
}

/** \du 列用户 */
export function listUsers(): string {
  return `SELECT USERNAME AS "Name", ACCOUNT_STATUS AS "Status" FROM DBA_USERS ORDER BY USERNAME`;
}

/** \dt 列表 (verbose=\dt+ 附带表注释)  */
export function listTables(p: Pattern, verbose = false): string {
  if (verbose) {
    return (
      `SELECT T.OWNER AS "Schema", T.TABLE_NAME AS "Name", C.COMMENTS AS "Description" ` +
      `FROM ALL_TABLES T ` +
      `LEFT JOIN ALL_TAB_COMMENTS C ON C.OWNER = T.OWNER AND C.TABLE_NAME = T.TABLE_NAME ` +
      `WHERE T.OWNER LIKE '${p.owner}' AND T.TABLE_NAME LIKE '${p.like}' ` +
      `ORDER BY T.OWNER, T.TABLE_NAME`
    );
  }
  return (
    `SELECT OWNER AS "Schema", TABLE_NAME AS "Name" FROM ALL_TABLES ` +
    `WHERE OWNER LIKE '${p.owner}' AND TABLE_NAME LIKE '${p.like}' ` +
    `ORDER BY OWNER, TABLE_NAME`
  );
}

/** \ds 序列 */
export function listSequences(p: Pattern): string {
  return (
    `SELECT SEQUENCE_OWNER AS "Schema", SEQUENCE_NAME AS "Name", ` +
    `MIN_VALUE AS "Min", MAX_VALUE AS "Max", INCREMENT_BY AS "Increment" ` +
    `FROM ALL_SEQUENCES ` +
    `WHERE SEQUENCE_OWNER LIKE '${p.owner}' AND SEQUENCE_NAME LIKE '${p.like}' ` +
    `ORDER BY SEQUENCE_OWNER, SEQUENCE_NAME`
  );
}

/** \sv <view> 视图定义 (ALL_VIEWS.TEXT, 单行整段)  */
export function showView(owner: string, name: string): string {
  return (
    `SELECT TEXT FROM ALL_VIEWS ` +
    `WHERE OWNER = '${lit(owner)}' AND VIEW_NAME = '${lit(name)}'`
  );
}

/** \sf <func> 函数/过程源码 (ALL_SOURCE, 按行号顺序拼接)  */
export function showFunction(owner: string, name: string): string {
  return (
    `SELECT TEXT FROM ALL_SOURCE ` +
    `WHERE OWNER = '${lit(owner)}' AND NAME = '${lit(name)}' ` +
    `AND TYPE IN ('FUNCTION','PROCEDURE') ORDER BY LINE`
  );
}

/**
 * \ef / \ev: 由对象源码拼出可直接执行的 CREATE OR REPLACE DDL (供编辑器预填).
 * source 非空 → 载入既有定义; source 为空 → 骨架模板 (仅用于无参新建;
 * 具名但不存在的情况由调用方 editObject 提前拦截报错, 不会走到这里的骨架分支).
 * - view: ALL_VIEWS.TEXT 仅是 SELECT 体, 包成 CREATE OR REPLACE VIEW ... AS, 以 ; 终止.
 * - function: DM 的 \sf 已是完整 CREATE OR REPLACE FUNCTION/PROCEDURE, 仅追加独占行 / 终止 PL/SQL 块.
 */
export function buildEditTemplate(
  kind: 'function' | 'view',
  owner: string,
  name: string,
  source: string
): string {
  const o = owner.toUpperCase();
  const n = name.toUpperCase();
  const body = source.trim();
  if (kind === 'view') {
    return `CREATE OR REPLACE VIEW "${o}"."${n}" AS\n${body || 'SELECT 1 AS col FROM DUAL'};\n`;
  }
  if (body) return `${body}\n/\n`;
  return `CREATE OR REPLACE FUNCTION "${o}"."${n}" RETURN INT AS\nBEGIN\n  RETURN 0;\nEND;\n/\n`;
}

/** \dv 视图 */
export function listViews(p: Pattern): string {
  return (
    `SELECT OWNER AS "Schema", VIEW_NAME AS "Name" FROM ALL_VIEWS ` +
    `WHERE OWNER LIKE '${p.owner}' AND VIEW_NAME LIKE '${p.like}' ` +
    `ORDER BY OWNER, VIEW_NAME`
  );
}

/** \di 索引 */
export function listIndexes(p: Pattern): string {
  return (
    `SELECT OWNER AS "Schema", INDEX_NAME AS "Name", TABLE_NAME AS "Table" FROM ALL_INDEXES ` +
    `WHERE OWNER LIKE '${p.owner}' AND INDEX_NAME LIKE '${p.like}' ` +
    `ORDER BY OWNER, INDEX_NAME`
  );
}

/** \df 函数/过程 */
export function listFunctions(p: Pattern): string {
  return (
    `SELECT OWNER AS "Schema", OBJECT_NAME AS "Name", OBJECT_TYPE AS "Type" FROM ALL_OBJECTS ` +
    `WHERE OBJECT_TYPE IN ('FUNCTION','PROCEDURE') ` +
    `AND OWNER LIKE '${p.owner}' AND OBJECT_NAME LIKE '${p.like}' ` +
    `ORDER BY OWNER, OBJECT_NAME`
  );
}

/** \d <pat> 把通配 pattern 解析为匹配的关系 (表/视图) 列表; owner/like 为已大写的 LIKE 模式 */
export function resolveRelations(owner: string, like: string): string {
  return (
    `SELECT OWNER, OBJECT_NAME, OBJECT_TYPE FROM ALL_OBJECTS ` +
    `WHERE OBJECT_TYPE IN ('TABLE','VIEW') ` +
    `AND OWNER LIKE '${owner}' AND OBJECT_NAME LIKE '${like}' ` +
    `ORDER BY OWNER, OBJECT_NAME`
  );
}

/** \d <table> 表结构 */
export function describeTable(owner: string, name: string, verbose: boolean): string {
  const comment = verbose ? `, C.COMMENTS AS "Comment"` : '';
  const join = verbose
    ? `LEFT JOIN ALL_COL_COMMENTS C ON C.OWNER = T.OWNER AND C.TABLE_NAME = T.TABLE_NAME AND C.COLUMN_NAME = T.COLUMN_NAME `
    : '';
  return (
    `SELECT T.COLUMN_NAME AS "Column", ` +
    `CASE ` +
    `WHEN T.DATA_TYPE IN ('CHAR','VARCHAR','VARCHAR2','CHARACTER') THEN T.DATA_TYPE||'('||T.DATA_LENGTH||')' ` +
    `WHEN T.DATA_TYPE IN ('NUMBER','NUMERIC','DECIMAL','DEC') AND T.DATA_PRECISION IS NOT NULL THEN T.DATA_TYPE||'('||T.DATA_PRECISION||','||NVL(T.DATA_SCALE,0)||')' ` +
    `ELSE T.DATA_TYPE END AS "Type", ` +
    `DECODE(T.NULLABLE,'Y','','N','not null') AS "Nullable", ` +
    `T.DATA_DEFAULT AS "Default"${comment} ` +
    `FROM ALL_TAB_COLUMNS T ${join}` +
    `WHERE T.OWNER = '${lit(owner)}' AND T.TABLE_NAME = '${lit(name)}' ` +
    `ORDER BY T.COLUMN_ID`
  );
}

/** \d <table> 索引区块: 索引名 + 是否唯一 + 列 (LISTAGG 拼列) */
export function describeIndexes(owner: string, name: string): string {
  return (
    `SELECT i.INDEX_NAME AS "Index", ` +
    `DECODE(i.UNIQUENESS,'UNIQUE','unique','') AS "Unique", ` +
    `LISTAGG(c.COLUMN_NAME, ', ') WITHIN GROUP (ORDER BY c.COLUMN_POSITION) AS "Columns" ` +
    `FROM ALL_INDEXES i ` +
    `JOIN ALL_IND_COLUMNS c ON c.INDEX_OWNER = i.OWNER AND c.INDEX_NAME = i.INDEX_NAME ` +
    `WHERE i.TABLE_OWNER = '${lit(owner)}' AND i.TABLE_NAME = '${lit(name)}' ` +
    `GROUP BY i.INDEX_NAME, i.UNIQUENESS ` +
    `ORDER BY i.INDEX_NAME`
  );
}

/** \d <table> 主键区块: 约束名 + 列 */
export function describePrimaryKey(owner: string, name: string): string {
  return (
    `SELECT a.CONSTRAINT_NAME AS "Name", ` +
    `(SELECT LISTAGG(cc.COLUMN_NAME, ', ') WITHIN GROUP (ORDER BY cc.POSITION) ` +
    `FROM ALL_CONS_COLUMNS cc WHERE cc.OWNER = a.OWNER AND cc.CONSTRAINT_NAME = a.CONSTRAINT_NAME) AS "Columns" ` +
    `FROM ALL_CONSTRAINTS a ` +
    `WHERE a.OWNER = '${lit(owner)}' AND a.TABLE_NAME = '${lit(name)}' AND a.CONSTRAINT_TYPE = 'P'`
  );
}

/** \d <table> 外键区块: 约束名 + 本表列 + 引用表 + 引用列 (标量子查询避免笛卡尔积) */
export function describeForeignKeys(owner: string, name: string): string {
  return (
    `SELECT a.CONSTRAINT_NAME AS "Name", ` +
    `(SELECT LISTAGG(cc.COLUMN_NAME, ', ') WITHIN GROUP (ORDER BY cc.POSITION) ` +
    `FROM ALL_CONS_COLUMNS cc WHERE cc.OWNER = a.OWNER AND cc.CONSTRAINT_NAME = a.CONSTRAINT_NAME) AS "Columns", ` +
    `r.TABLE_NAME AS "References", ` +
    `(SELECT LISTAGG(rc.COLUMN_NAME, ', ') WITHIN GROUP (ORDER BY rc.POSITION) ` +
    `FROM ALL_CONS_COLUMNS rc WHERE rc.OWNER = a.R_OWNER AND rc.CONSTRAINT_NAME = a.R_CONSTRAINT_NAME) AS "Ref columns" ` +
    `FROM ALL_CONSTRAINTS a ` +
    `JOIN ALL_CONSTRAINTS r ON r.OWNER = a.R_OWNER AND r.CONSTRAINT_NAME = a.R_CONSTRAINT_NAME ` +
    `WHERE a.OWNER = '${lit(owner)}' AND a.TABLE_NAME = '${lit(name)}' AND a.CONSTRAINT_TYPE = 'R' ` +
    `ORDER BY a.CONSTRAINT_NAME`
  );
}

/** \db 表空间 (DM 映射 DBA_TABLESPACES; verbose=\db+ 附数据文件数与总字节) */
export function listTablespaces(p: Pattern, verbose = false): string {
  if (verbose) {
    return (
      `SELECT t.TABLESPACE_NAME AS "Name", t.STATUS AS "Status", t.CONTENTS AS "Contents", ` +
      `NVL(d.FILES, 0) AS "Files", NVL(d.BYTES, 0) AS "Size(bytes)" ` +
      `FROM DBA_TABLESPACES t ` +
      `LEFT JOIN (SELECT TABLESPACE_NAME, COUNT(*) AS FILES, SUM(BYTES) AS BYTES FROM DBA_DATA_FILES GROUP BY TABLESPACE_NAME) d ` +
      `ON d.TABLESPACE_NAME = t.TABLESPACE_NAME ` +
      `WHERE t.TABLESPACE_NAME LIKE '${p.like}' ORDER BY t.TABLESPACE_NAME`
    );
  }
  return (
    `SELECT TABLESPACE_NAME AS "Name", STATUS AS "Status", CONTENTS AS "Contents" ` +
    `FROM DBA_TABLESPACES WHERE TABLESPACE_NAME LIKE '${p.like}' ORDER BY TABLESPACE_NAME`
  );
}

/** \dp / \z 对象权限 (DM 映射 DBA_TAB_PRIVS; 每对象一行, GRANTEE=PRIVILEGE 聚合, * 表可再授) */
export function listPrivileges(p: Pattern): string {
  return (
    `SELECT OWNER AS "Schema", TABLE_NAME AS "Name", ` +
    `LISTAGG(GRANTEE || '=' || PRIVILEGE || DECODE(GRANTABLE, 'YES', '*', ''), ', ') ` +
    `WITHIN GROUP (ORDER BY GRANTEE, PRIVILEGE) AS "Access privileges" ` +
    `FROM DBA_TAB_PRIVS ` +
    `WHERE OWNER LIKE '${p.owner}' AND TABLE_NAME LIKE '${p.like}' ` +
    `GROUP BY OWNER, TABLE_NAME ORDER BY OWNER, TABLE_NAME`
  );
}

/** \dconfig 参数 (DM 映射 V$PARAMETER; 名按 pattern 过滤, 对齐 psql \dconfig) */
export function listParameters(p: Pattern): string {
  return (
    `SELECT NAME AS "Parameter", VALUE AS "Value", TYPE AS "Type" ` +
    `FROM V$PARAMETER WHERE UPPER(NAME) LIKE '${p.like}' ORDER BY NAME`
  );
}

/** \dm 物化视图 (DM 映射 ALL_MVIEWS; verbose=\dm+ 附刷新方式/失效状态) */
export function listMviews(p: Pattern, verbose = false): string {
  const extra = verbose
    ? `, REFRESH_METHOD AS "Method", STALENESS AS "Staleness"`
    : '';
  return (
    `SELECT OWNER AS "Schema", MVIEW_NAME AS "Name", REFRESH_MODE AS "Refresh"${extra} ` +
    `FROM ALL_MVIEWS ` +
    `WHERE OWNER LIKE '${p.owner}' AND MVIEW_NAME LIKE '${p.like}' ` +
    `ORDER BY OWNER, MVIEW_NAME`
  );
}

/**
 * \sessions 活动会话 (dmsql 映射 V$SESSIONS; verbose=\sessions+ 附事务/登录/最近活动时间, 全量 SQL)
 * SQL_TEXT 折叠连续空白 (含换行) 避免破坏表格对齐; 非详细时截断到 60 字符.
 * ACTIVE 会话排在前.
 */
export function listSessions(verbose = false): string {
  const sqlCol = verbose
    ? `REGEXP_REPLACE(SQL_TEXT, '[[:space:]]+', ' ')`
    : `SUBSTR(REGEXP_REPLACE(SQL_TEXT, '[[:space:]]+', ' '), 1, 60)`;
  const extra = verbose
    ? `, TRX_ID AS "Trx", CREATE_TIME AS "Login", LAST_SEND_TIME AS "Last activity"`
    : '';
  return (
    `SELECT SESS_ID AS "Session", USER_NAME AS "User", STATE AS "State", ` +
    `CLNT_IP AS "Client", CLNT_TYPE AS "App"${extra}, ${sqlCol} AS "Query" ` +
    `FROM V$SESSIONS ORDER BY DECODE(STATE, 'ACTIVE', 0, 1), SESS_ID`
  );
}

/**
 * \locks 锁与事务等待 (dmsql 映射 V$LOCK + V$TRX + V$SESSIONS; TABLE_ID 解析为对象名).
 * verbose=\locks+ 附 TABLE_ID/行号/线程. 被阻塞的排在前.
 */
export function listLocks(verbose = false): string {
  const extra = verbose
    ? `, L.TABLE_ID AS "Table id", L.ROW_IDX AS "Row", L.THRD_ID AS "Thread"`
    : '';
  // 非详细: 滤掉纯读意向锁 (IS) 噪音 - 仅留被阻塞的与写锁 (含查询自身对数据字典的 IS 锁);
  // \locks+ 不过滤, 显示全部锁.
  const filter = verbose ? '' : `WHERE (L.BLOCKED <> 0 OR L.LMODE <> 'IS') `;
  return (
    `SELECT L.TRX_ID AS "Trx", T.SESS_ID AS "Session", S.USER_NAME AS "User", ` +
    `L.LTYPE AS "Type", L.LMODE AS "Mode", DECODE(L.BLOCKED, 0, '', 'YES') AS "Blocked", ` +
    `O.OWNER AS "Schema", O.OBJECT_NAME AS "Object"${extra} ` +
    `FROM V$LOCK L ` +
    `LEFT JOIN V$TRX T ON T.ID = L.TRX_ID ` +
    `LEFT JOIN V$SESSIONS S ON S.SESS_ID = T.SESS_ID ` +
    `LEFT JOIN DBA_OBJECTS O ON O.OBJECT_ID = L.TABLE_ID ` +
    filter +
    `ORDER BY L.BLOCKED DESC, L.TRX_ID, O.OWNER, O.OBJECT_NAME`
  );
}

/**
 * \encoding 信息: 客户端输出编码 (dmsql 写 stdout 的字节编码, 运行时可切) +
 * 库字符集 (查 SF_GET_UNICODE_FLAG: 0=GB18030, 1=UTF-8, 2=EUC-KR) .
 */
export function encodingInfo(clientEnc: string): string {
  return (
    `SELECT '${clientEnc.replace(/'/g, "''")}' AS "Client output encoding", ` +
    `CASE SF_GET_UNICODE_FLAG() ` +
    `WHEN 0 THEN 'GB18030' WHEN 1 THEN 'UTF-8' WHEN 2 THEN 'EUC-KR' ` +
    `ELSE 'unknown(' || SF_GET_UNICODE_FLAG() || ')' END AS "Database charset" ` +
    `FROM DUAL`
  );
}

/** \d <table> 检查约束区块: 约束名 + 条件 (DM 不为 NOT NULL 自动生成 check, 故无需过滤) */
export function describeChecks(owner: string, name: string): string {
  return (
    `SELECT CONSTRAINT_NAME AS "Name", SEARCH_CONDITION AS "Check" ` +
    `FROM ALL_CONSTRAINTS ` +
    `WHERE OWNER = '${lit(owner)}' AND TABLE_NAME = '${lit(name)}' AND CONSTRAINT_TYPE = 'C' ` +
    `ORDER BY CONSTRAINT_NAME`
  );
}

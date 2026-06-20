/**
 * 元命令 → DM 数据字典 SQL 构造
 *
 * DM 兼容 Oracle 数据字典（ALL_ / DBA_ / V$ 系列）。标识符默认大写。
 */

/** 解析 pattern：支持 schema.name、通配 * → %、? → _ */
export interface Pattern {
  owner: string;
  /** 用于 LIKE 的名字模式（已大写）；无通配时即精确匹配 */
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

/** 通配转换 + 大写；同时转义 SQL 字符串字面量的单引号 */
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

/** \dt 列表 */
export function listTables(p: Pattern): string {
  return (
    `SELECT OWNER AS "Schema", TABLE_NAME AS "Name" FROM ALL_TABLES ` +
    `WHERE OWNER LIKE '${p.owner}' AND TABLE_NAME LIKE '${p.like}' ` +
    `ORDER BY OWNER, TABLE_NAME`
  );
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

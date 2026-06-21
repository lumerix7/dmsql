/**
 * 逻辑导出核心: 解析目标表 → 表 DDL (DBMS_METADATA.GET_DDL) + 逐行 INSERT.
 *
 * 复用现有 core: connection / query-engine (全局 fetchAsString/fetchAsBuffer 已设) .
 * 产物是纯 .sql, 用 `dmsql -f` 回放, 不依赖 dmrestore.
 *
 * 标识符大小写: owner/表/列一律从数据字典取**精确大小写**并双引号包裹
 *  (本库对象名实测带引号小写存储, 如 "patrol_point"/"id") , 绝不 toUpperCase.
 *  pattern 匹配走 UPPER(...) LIKE UPPER(...) 大小写不敏感, 但产出的标识符精确.
 */

import type { Connection } from '../core/connection';
import { runStatement } from '../core/query-engine';
import type { Row } from '../core/types';
import { toSqlLiteral } from './literal';

export interface DumpOptions {
  /** -n: include schema 通配 (可重复) */
  schemas: string[];
  /** -N: exclude schema 通配 (可重复) */
  excludeSchemas: string[];
  /** -t: include table 通配 (可重复, 支持 owner.name) */
  tables: string[];
  /** -T: exclude table 通配 (可重复) */
  excludeTables: string[];
  /** -s: 仅 DDL */
  schemaOnly: boolean;
  /** -a: 仅数据 */
  dataOnly: boolean;
  /** -c: 回放前清理 (DROP / TRUNCATE) */
  clean: boolean;
  /** --if-exists: 配合 --clean 用 IF EXISTS */
  ifExists: boolean;
  /** --if-not-exists: CREATE TABLE/SEQUENCE 注入 IF NOT EXISTS (幂等建; 与 clean 互斥, 由调用方保证) */
  ifNotExists: boolean;
  /** 去 owner 限定 (默认 true, 利于迁移; CLI `--owner` 关闭) */
  noOwner: boolean;
  /** --target-schema: 脚本头 SET SCHEMA "<name>" */
  targetSchema?: string;
  /** 缺省 owner (连接的 schema 或 user) : 无 -n 且 -t 未带 owner 时使用 */
  defaultSchema: string;
  /** -v: 进度写 stderr */
  verbose: boolean;
  /** 客户端版本号 (写入脚本头注释) */
  version: string;
  /** 生成时间戳 (写入脚本头注释) ; 调用方传入, 便于测试可控 */
  generatedAt: string;
}

interface TableRef {
  owner: string;
  name: string;
}

interface SeqRef {
  owner: string;
  name: string;
}

/** owner+name 合成唯一键 (精确大小写; \u0000 分隔避免与名字内容冲突) */
function refKey(owner: string, name: string): string {
  return owner + '\u0000' + name;
}

/** FK 依赖边: child 表依赖 parent 表 (parent 须先建/先灌) */
export interface FkEdge {
  child: string;
  parent: string;
}

/**
 * 按 FK 依赖拓扑排序 (父表在前). DFS 后序: 先递归依赖 (parent) 再压入自身.
 * 只考虑集合内的边; 自引用 (child===parent) 忽略 (不影响表序) .
 * 检测到回边 → cyclic=true (仍给出尽力顺序, 不丢表) .
 */
export function orderByDependency(
  keys: string[],
  edges: FkEdge[]
): { order: string[]; cyclic: boolean } {
  const inSet = new Set(keys);
  const deps = new Map<string, string[]>();
  for (const k of keys) deps.set(k, []);
  for (const e of edges) {
    if (e.child !== e.parent && inSet.has(e.child) && inSet.has(e.parent)) {
      deps.get(e.child)!.push(e.parent);
    }
  }
  const order: string[] = [];
  const state = new Map<string, number>(); // 0/undef=未访问, 1=访问中, 2=完成
  let cyclic = false;
  const visit = (k: string): void => {
    const s = state.get(k) ?? 0;
    if (s === 2) return;
    if (s === 1) {
      cyclic = true;
      return;
    }
    state.set(k, 1);
    for (const p of deps.get(k) ?? []) visit(p);
    state.set(k, 2);
    order.push(k);
  };
  for (const k of keys) visit(k);
  return { order, cyclic };
}

/** 导出主流程; 返回退出码 (0 成功, 1 无匹配/错误) */
export async function dump(
  conn: Connection,
  opts: DumpOptions,
  out: NodeJS.WritableStream
): Promise<number> {
  const resolved = await resolveTables(conn, opts);
  if (resolved.length === 0) {
    process.stderr.write('dmdump: no matching tables found\n');
    return 1;
  }
  // v2: 按 FK 依赖拓扑排序 (父表在前) - 内联 FK + 父先建先灌即可回放, 无需剥离/延后约束.
  const tables = await orderTablesByFk(conn, resolved);
  if (opts.verbose) {
    process.stderr.write(`dmdump: ${tables.length} table(s) to dump\n`);
  }
  // schema 级导出 (无 -t include) 才带序列; 定向 -t 单表不牵连同 schema 的序列.
  const schemaScoped = opts.tables.length === 0;
  const sequences =
    !opts.dataOnly && schemaScoped ? await resolveSequences(conn, tables, opts) : [];

  writeHeader(out, opts);

  // 仅数据时跳过 SET_TRANSFORM_PARAM (无 DDL)
  if (!opts.dataOnly) {
    await configureMetadata(conn, opts);
  }

  // --clean: 反序 DROP - 子表先于父表 (避免 FK 阻塞) ; 表全部 drop 后再 drop 序列.
  if (opts.clean) {
    const ifExists = opts.ifExists ? 'IF EXISTS ' : '';
    if (opts.dataOnly) {
      // 仅数据: TRUNCATE (反序, 子表先)
      for (const t of [...tables].reverse()) {
        out.write(`TRUNCATE TABLE ${tableRef(t, opts.noOwner)};\n`);
      }
    } else {
      for (const t of [...tables].reverse()) {
        out.write(`DROP TABLE ${ifExists}${tableRef(t, opts.noOwner)};\n`);
      }
      for (const s of [...sequences].reverse()) {
        out.write(`DROP SEQUENCE ${ifExists}${seqRef(s, opts.noOwner)};\n`);
      }
    }
    out.write('\n');
  }

  // 正序建: 序列先于表 (表默认值可能引用) , 然后逐表 DDL + 数据.
  for (const s of sequences) {
    await dumpSequenceDdl(conn, s, opts, out);
  }
  for (const t of tables) {
    if (!opts.dataOnly) {
      await dumpTableDdl(conn, t, opts, out);
    }
    if (!opts.schemaOnly) {
      await dumpTableData(conn, t, opts, out);
    }
  }

  // 不写"尾部注释": DM 把末尾独立的纯注释片段当作空语句 → 解析报错 (回放会失败) .
  // 完成提示走 stderr.
  if (opts.verbose) process.stderr.write('dmdump: done\n');
  return 0;
}

/** 脚本头: ON_ERROR_STOP (必须最前) + 注释 + 可选 SET SCHEMA */
function writeHeader(out: NodeJS.WritableStream, opts: DumpOptions): void {
  // ON_ERROR_STOP 必须在最前: runner 遇元命令 (\set) 会 flush 累积的 SQL 缓冲;
  // 若元命令前是纯注释块, 该块会被当成空语句发给 DB 而解析报错. 把 \set 放第一行,
  // 此时缓冲为空, flush 无害; 后续注释会附着到下一条真实 SQL (DM 容忍前导注释) .
  // 回放含 DDL 时无法整体回滚 (DM DDL 自动提交) ; 首错即停, 便于定位.
  out.write('\\set ON_ERROR_STOP on\n');
  out.write(`-- dmdump ${opts.version} logical dump\n`);
  out.write(`-- generated at ${opts.generatedAt}\n`);
  const mode = opts.dataOnly ? 'data only' : opts.schemaOnly ? 'schema only' : 'schema + data';
  // 注释里不用 ';' (规避 splitter 边界歧义) , 用 '|' 分隔
  out.write(`-- mode: ${mode} | owner-qualified: ${opts.noOwner ? 'no' : 'yes'}\n`);
  if (opts.targetSchema) {
    out.write(`SET SCHEMA "${opts.targetSchema}";\n`);
  }
  out.write('\n');
}

/**
 * 解析目标表为 [{owner, name}] (精确大小写) .
 * 用 ALL_TABLES + UPPER(..) LIKE UPPER(..) 大小写不敏感匹配, 取回字典精确名.
 */
async function resolveTables(conn: Connection, opts: DumpOptions): Promise<TableRef[]> {
  const sql = buildResolveSql(opts);
  const res = await runStatement(conn, sql);
  const out: TableRef[] = [];
  if (res.kind === 'query') {
    for await (const row of res.rows) {
      out.push({ owner: String(row.OWNER), name: String(row.TABLE_NAME) });
    }
  }
  return out;
}

/** 构造解析 SQL (导出, 便于单测断言关键片段) */
export function buildResolveSql(opts: DumpOptions): string {
  const incOwner = opts.schemas.map(toLike);
  const excOwner = opts.excludeSchemas.map(toLike);
  const incTab = opts.tables.map(parseObjPattern);
  const excTab = opts.excludeTables.map(parseObjPattern);

  // 缺省 owner 作用域: 有 -n 用 -n 集合, 否则限定连接缺省 schema
  const defaultOwnerScope =
    incOwner.length > 0
      ? `(${incOwner.map((o) => ownerLikeExpr(o)).join(' OR ')})`
      : `UPPER(OWNER) = UPPER('${escLit(opts.defaultSchema)}')`;

  const includes =
    incTab.length > 0
      ? `(${incTab.map((t) => tablePredicate(t, defaultOwnerScope)).join(' OR ')})`
      : defaultOwnerScope;

  const clauses = [includes];
  for (const o of excOwner) clauses.push(`NOT ${ownerLikeExpr(o)}`);
  for (const t of excTab) {
    // 排除表的 owner 未指定时对所有 owner 生效
    const ownerExpr = t.ownerLike ? ownerLikeExpr(t.ownerLike) : '1=1';
    clauses.push(`NOT (${ownerExpr} AND ${nameLikeExpr(t.nameLike)})`);
  }

  return (
    `SELECT OWNER, TABLE_NAME FROM ALL_TABLES WHERE ${clauses.join(' AND ')} ` +
    `ORDER BY OWNER, TABLE_NAME`
  );
}

interface ObjPattern {
  ownerLike?: string;
  nameLike: string;
}

/** 解析 -t/-T 模式: 支持 owner.name; 通配 * → %, ? → _ */
function parseObjPattern(arg: string): ObjPattern {
  const dot = arg.indexOf('.');
  if (dot >= 0) {
    return { ownerLike: toLike(arg.slice(0, dot)), nameLike: toLike(arg.slice(dot + 1)) || '%' };
  }
  return { nameLike: toLike(arg) };
}

function tablePredicate(t: ObjPattern, defaultOwnerScope: string): string {
  const owner = t.ownerLike ? ownerLikeExpr(t.ownerLike) : defaultOwnerScope;
  return `(${owner} AND ${nameLikeExpr(t.nameLike)})`;
}

function ownerLikeExpr(like: string): string {
  return `UPPER(OWNER) LIKE UPPER('${like}')`;
}

function nameLikeExpr(like: string): string {
  return `UPPER(TABLE_NAME) LIKE UPPER('${like}')`;
}

/** 通配转换 (* → %, ? → _) + 转义单引号 (供 LIKE 字面量) */
function toLike(s: string): string {
  return s.trim().replace(/\*/g, '%').replace(/\?/g, '_').replace(/'/g, "''");
}

/** 仅转义单引号 (供 = 字面量) */
function escLit(s: string): string {
  return s.replace(/'/g, "''");
}

/**
 * 配置 DBMS_METADATA 输出: 去存储/段属性, 开 SQL 终止符与美化.
 * 参数名在 DM 上的支持情况待验证 -- 逐条执行, 单条失败仅告警不致命 (GET_DDL 仍可用) .
 */
async function configureMetadata(conn: Connection, opts: DumpOptions): Promise<void> {
  const params: Array<[string, boolean]> = [
    ['STORAGE', false],
    ['SEGMENT_ATTRIBUTES', false],
    ['SQLTERMINATOR', true],
    ['PRETTY', true],
  ];
  if (opts.noOwner) params.push(['EMIT_SCHEMA', false]);

  for (const [key, val] of params) {
    const sql =
      `BEGIN DBMS_METADATA.SET_TRANSFORM_PARAM(DBMS_METADATA.SESSION_TRANSFORM, ` +
      `'${key}', ${val ? 'TRUE' : 'FALSE'}); END;`;
    try {
      await runStatement(conn, sql);
    } catch {
      if (opts.verbose) {
        process.stderr.write(`dmdump: SET_TRANSFORM_PARAM ${key} not supported, skipped\n`);
      }
    }
  }
}

/** 单表 DDL: GET_DDL('TABLE', name, owner) ; 默认去 owner 前缀 (--owner 保留) ; --clean 加 DROP */
async function dumpTableDdl(
  conn: Connection,
  t: TableRef,
  opts: DumpOptions,
  out: NodeJS.WritableStream
): Promise<void> {
  if (opts.verbose) process.stderr.write(`dmdump: dumping schema of ${t.owner}.${t.name}\n`);

  // DROP 由 dump() 的 --clean 阶段统一反序发出 (子表先, 避免 FK 阻塞) , 此处只产 CREATE.
  const sql = `SELECT DBMS_METADATA.GET_DDL('TABLE', '${escLit(t.name)}', '${escLit(t.owner)}') AS DDL FROM DUAL`;
  const res = await runStatement(conn, sql);
  let ddl = '';
  if (res.kind === 'query') {
    for await (const row of res.rows) {
      const cell = row.DDL;
      ddl = cell == null ? '' : String(cell);
    }
  }
  // GET_DDL 的 CLOB 常带 CRLF; 统一为 LF, 避免产物混用行尾
  ddl = ddl.replace(/\r\n/g, '\n').trim();
  if (!ddl) {
    process.stderr.write(`dmdump: warning: empty DDL for ${t.owner}.${t.name}\n`);
    return;
  }

  // GET_DDL 可能仍带 "OWNER". 前缀 (EMIT_SCHEMA 未必支持) -- 文本剥离兜底
  if (opts.noOwner) {
    ddl = ddl.split(`"${t.owner}".`).join('');
  }
  // --if-not-exists: 注入幂等建 (DM 支持 CREATE TABLE IF NOT EXISTS)
  if (opts.ifNotExists) {
    ddl = ddl.replace(/^CREATE TABLE /, 'CREATE TABLE IF NOT EXISTS ');
  }

  out.write(ddl);
  if (!ddl.endsWith(';')) out.write(';');
  out.write('\n\n');
}

/** 单表数据: SELECT * → 逐行 INSERT (列名显式, 字面量按列类型转义) */
async function dumpTableData(
  conn: Connection,
  t: TableRef,
  opts: DumpOptions,
  out: NodeJS.WritableStream
): Promise<void> {
  if (opts.verbose) process.stderr.write(`dmdump: dumping data of ${t.owner}.${t.name}\n`);

  const ref = tableRef(t, opts.noOwner);

  // 仅数据 + clean 的 TRUNCATE 已由 dump() 的 --clean 阶段反序统一发出 (子表先) .

  // extendedMetaData=true: dmdb 默认 metaData 只有列名; 开启后才拿到 dbTypeName,
  // 而 toSqlLiteral 的引号判定完全依赖列类型 (见 literal.ts 头部说明) .
  const res = await runStatement(conn, `SELECT * FROM ${tableRef(t, false)}`, [], undefined, true, true);
  if (res.kind !== 'query') return;

  const cols = res.columns;
  const colList = cols.map((c) => `"${c.name}"`).join(', ');
  let count = 0;
  for await (const row of res.rows) {
    const values = cols.map((c) => toSqlLiteral((row as Row)[c.name], c.dbTypeName)).join(', ');
    out.write(`INSERT INTO ${ref} (${colList}) VALUES (${values});\n`);
    count++;
  }
  if (count > 0) out.write('\n');
  if (opts.verbose) process.stderr.write(`dmdump:   ${count} row(s) from ${t.owner}.${t.name}\n`);
}

/** 表引用: noOwner → "tab"; 否则 "owner"."tab" */
function tableRef(t: TableRef, noOwner: boolean): string {
  return noOwner ? `"${t.name}"` : `"${t.owner}"."${t.name}"`;
}

/** 序列引用: noOwner → "seq"; 否则 "owner"."seq" */
function seqRef(s: SeqRef, noOwner: boolean): string {
  return noOwner ? `"${s.name}"` : `"${s.owner}"."${s.name}"`;
}

/**
 * 按 FK 依赖对已解析的表拓扑排序 (父表在前) .
 * 查所选表 owner 范围内的 FK 边, 过滤到所选集合内, 拓扑排序; 检测到环则告警 + 尽力序.
 */
async function orderTablesByFk(conn: Connection, tables: TableRef[]): Promise<TableRef[]> {
  if (tables.length < 2) return tables;
  const owners = [...new Set(tables.map((t) => t.owner))];
  const ownerList = owners.map((o) => `'${escLit(o)}'`).join(', ');
  const sql =
    `SELECT a.OWNER AS C_OWNER, a.TABLE_NAME AS C_NAME, r.OWNER AS P_OWNER, r.TABLE_NAME AS P_NAME ` +
    `FROM ALL_CONSTRAINTS a ` +
    `JOIN ALL_CONSTRAINTS r ON a.R_OWNER = r.OWNER AND a.R_CONSTRAINT_NAME = r.CONSTRAINT_NAME ` +
    `WHERE a.CONSTRAINT_TYPE = 'R' AND a.OWNER IN (${ownerList})`;
  const edges: FkEdge[] = [];
  try {
    const res = await runStatement(conn, sql);
    if (res.kind === 'query') {
      for await (const row of res.rows) {
        edges.push({
          child: refKey(String(row.C_OWNER), String(row.C_NAME)),
          parent: refKey(String(row.P_OWNER), String(row.P_NAME)),
        });
      }
    }
  } catch {
    return tables; // FK 查询失败不致命: 退回原序
  }
  const keys = tables.map((t) => refKey(t.owner, t.name));
  const { order, cyclic } = orderByDependency(keys, edges);
  if (cyclic) {
    process.stderr.write(
      'dmdump: warning: circular foreign keys detected; table order is best-effort ' +
        '(replay may need manual constraint handling)\n'
    );
  }
  const byKey = new Map(tables.map((t) => [refKey(t.owner, t.name), t]));
  return order.map((k) => byKey.get(k)).filter((t): t is TableRef => t !== undefined);
}

/** 解析所选表 owner 范围内的全部序列 (schema 级导出用) */
async function resolveSequences(
  conn: Connection,
  tables: TableRef[],
  opts: DumpOptions
): Promise<SeqRef[]> {
  const owners = [...new Set(tables.map((t) => t.owner))];
  const ownerList = owners.map((o) => `'${escLit(o)}'`).join(', ');
  const sql =
    `SELECT SEQUENCE_OWNER, SEQUENCE_NAME FROM ALL_SEQUENCES ` +
    `WHERE SEQUENCE_OWNER IN (${ownerList}) ORDER BY SEQUENCE_OWNER, SEQUENCE_NAME`;
  const out: SeqRef[] = [];
  try {
    const res = await runStatement(conn, sql);
    if (res.kind === 'query') {
      for await (const row of res.rows) {
        out.push({ owner: String(row.SEQUENCE_OWNER), name: String(row.SEQUENCE_NAME) });
      }
    }
  } catch {
    if (opts.verbose) process.stderr.write('dmdump: ALL_SEQUENCES query failed, skipping sequences\n');
  }
  return out;
}

/** 单序列 DDL: GET_DDL('SEQUENCE', ...) ; 默认去 owner 前缀 (--owner 保留) */
async function dumpSequenceDdl(
  conn: Connection,
  s: SeqRef,
  opts: DumpOptions,
  out: NodeJS.WritableStream
): Promise<void> {
  if (opts.verbose) process.stderr.write(`dmdump: dumping sequence ${s.owner}.${s.name}\n`);
  const sql = `SELECT DBMS_METADATA.GET_DDL('SEQUENCE', '${escLit(s.name)}', '${escLit(s.owner)}') AS DDL FROM DUAL`;
  let ddl = '';
  try {
    const res = await runStatement(conn, sql);
    if (res.kind === 'query') {
      for await (const row of res.rows) {
        ddl = row.DDL == null ? '' : String(row.DDL);
      }
    }
  } catch {
    process.stderr.write(`dmdump: warning: GET_DDL failed for sequence ${s.owner}.${s.name}\n`);
    return;
  }
  ddl = ddl.replace(/\r\n/g, '\n').trim();
  if (!ddl) return;
  if (opts.noOwner) ddl = ddl.split(`"${s.owner}".`).join('');
  if (opts.ifNotExists) ddl = ddl.replace(/^CREATE SEQUENCE /, 'CREATE SEQUENCE IF NOT EXISTS ');
  out.write(ddl);
  if (!ddl.endsWith(';')) out.write(';');
  out.write('\n\n');
}

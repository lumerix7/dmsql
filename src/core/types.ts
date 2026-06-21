/**
 * 公共类型定义
 */

/** 解析后的连接参数 */
export interface ConnectionParams {
  host: string;
  port: number;
  user: string;
  /** 未解析到时为 undefined, 由调用方决定是否提示输入 */
  password?: string;
  /**
   * 目标 schema. DM 是 schema 级 (类 Oracle) , 没有 psql 那种可切换的"库",
   * 故没有独立的 database 字段: psql 的 -d/positional/DMDATABASE 都归并到 schema.
   */
  schema?: string;
}

/** 列元信息 (来自 dmdb result.metaData)  */
export interface ColumnMeta {
  name: string;
  dbTypeName?: string;
  precision?: number;
  scale?: number;
  nullable?: boolean;
}

/** 单行记录 (OUT_FORMAT_OBJECT)  */
export type Row = Record<string, unknown>;

/** 查询结果: 列 + 行的异步迭代器 (游标分批)  */
export interface QueryResult {
  kind: 'query';
  columns: ColumnMeta[];
  rows: AsyncIterable<Row>;
}

/** DML/DDL 执行结果 */
export interface ExecResult {
  kind: 'exec';
  rowsAffected: number;
}

export type StatementResult = QueryResult | ExecResult;

/** 输出格式 */
export type OutputFormat = 'aligned' | 'force-aligned' | 'wrapped' | 'unaligned' | 'csv' | 'tsv' | 'json';

/** 渲染选项 */
export interface RenderOptions {
  format: OutputFormat;
  /** -t: 只输出数据行, 无表头/页脚 */
  tuplesOnly: boolean;
  /** -F: 非对齐模式字段分隔符 */
  fieldSeparator: string;
  /** NULL 显示串 */
  nullStr: string;
  /** 是否启用颜色 */
  color: boolean;
  /** 边框等级: 0 无 / 1 内部分隔 (默认) / 2 外框 (对齐 psql -P border)  */
  border: 0 | 1 | 2;
  /** 线条风格: ascii (默认, - | +) / unicode (─ │ ┼, box-drawing) 对齐 psql linestyle */
  lineStyle: 'ascii' | 'unicode';
  /** 扩展显示: 每列一行 (对齐 psql \x / -P expanded)  */
  expanded: boolean;
  /** 扩展显示 auto (对齐 psql \x auto) : 表宽超目标宽度时才转扩展显示 */
  expandedAuto?: boolean;
  /** wrapped 格式的目标宽度 (对齐 psql \pset columns) ; 0/未设 → 终端宽度, 非 TTY 回退 80 */
  columns?: number;
}

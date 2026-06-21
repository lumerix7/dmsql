/**
 * SQL 字面量转义 (逻辑导出的核心纯函数)
 *
 * 关键约束: 引号与写法必须按"列类型" (`metaData.dbTypeName`) 判, **绝不能看 JS 值类型**.
 * 因为取数策略 `fetchAsString=[CLOB,NUMBER]` 把 NUMBER 也转成了 JS 字符串 -- 此时
 * `'123'` (VARCHAR) 与 `'123'` (NUMBER) 在 JS 层无法区分, 只有列元数据知道该输出
 * `'123'` 还是 `123`. 故 `toSqlLiteral` 必须吃列类型.
 *
 * 目标是可被 `dmsql -f` 回放的 SQL 字面量 (而非 render/value 那种显示串) .
 */

/**
 * 把单元格值转为 SQL 字面量.
 * @param val 单元格原始值 (取数策略下: 字符/CLOB/NUMBER 多为 string, BLOB 为 Buffer, DATE 多为 Date, BIGINT 可能为 bigint)
 * @param colDbTypeName 列的 dbTypeName (来自 metaData) ; 大小写不敏感
 */
export function toSqlLiteral(val: unknown, colDbTypeName: string | undefined): string {
  if (val === null || val === undefined) return 'NULL';

  const t = (colDbTypeName ?? '').toUpperCase();

  // 二进制优先: BLOB/RAW/BINARY/VARBINARY/IMAGE/LONGVARBINARY → HEXTORAW('AABB..')
  if (isBinaryType(t)) return binaryLiteral(val);

  // 日期/时间戳: 显式 TO_DATE/TO_TIMESTAMP 格式, 规避 NLS 依赖
  if (isTimestampType(t)) return timestampLiteral(val);
  if (isDateType(t)) return dateLiteral(val);

  // 数值: 原样输出, 不加引号 (高精度 NUMBER / BIGINT 经 fetchAsString/bigint 已是无损串)
  if (isNumericType(t)) return numberLiteral(val);

  // 其余 (字符/CLOB/未知类型) 一律按字符串处理 -- 加引号最安全, 不会产出非法裸 token
  return stringLiteral(val);
}

/**
 * 把单元格值转为 CSV 字段的**原始文本** (供 `\copy from stdin csv` 字符串 bind, DM 隐式转换).
 * 与 toSqlLiteral 同样按列类型判, 但产出裸值 (无引号/TO_DATE/HEXTORAW):
 *   日期/时间戳 → ISO 串, 二进制 → hex (无 0x 前缀, 大写) , 数值 → 原样, 字符 → 原样.
 * 返回 `null` 表示 SQL NULL (调用方写 NULL 标记) ; 数值的 NaN/Inf/空串也归 null.
 */
export function toCsvField(val: unknown, colDbTypeName: string | undefined): string | null {
  if (val === null || val === undefined) return null;
  const t = (colDbTypeName ?? '').toUpperCase();
  if (isBinaryType(t)) {
    return Buffer.isBuffer(val)
      ? val.toString('hex').toUpperCase()
      : String(val).replace(/^0x/i, '').toUpperCase();
  }
  if (isTimestampType(t)) return val instanceof Date ? formatTimestamp(val) : String(val);
  if (isDateType(t)) return val instanceof Date ? formatDateTime(val) : String(val);
  if (isNumericType(t)) {
    if (typeof val === 'bigint') return val.toString();
    if (typeof val === 'number') return Number.isFinite(val) ? String(val) : null;
    const s = String(val).trim();
    return s === '' ? null : s;
  }
  return typeof val === 'string' ? val : String(val);
}

/** 字符串字面量: 单引号包裹, 内部 `'` → `''` */
function stringLiteral(val: unknown): string {
  const s = typeof val === 'string' ? val : String(val);
  return quote(s);
}

/** 单引号转义并包裹 */
function quote(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

/**
 * 数值字面量: 原样数字串, 不加引号.
 * 取数策略下 NUMBER/高精度多为 string (无损) ; BIGINT 可能为 bigint; 偶为 number.
 * 特殊值 (NaN/Infinity) 在 SQL 中无合法裸字面量 → 退化为 NULL (避免产出非法脚本) .
 */
function numberLiteral(val: unknown): string {
  if (typeof val === 'bigint') return val.toString();
  if (typeof val === 'number') {
    return Number.isFinite(val) ? String(val) : 'NULL';
  }
  const s = String(val).trim();
  return s === '' ? 'NULL' : s;
}

/** 日期字面量: TO_DATE('YYYY-MM-DD HH24:MI:SS', ...) */
function dateLiteral(val: unknown): string {
  const s = val instanceof Date ? formatDateTime(val) : String(val);
  return `TO_DATE(${quote(s)}, 'YYYY-MM-DD HH24:MI:SS')`;
}

/**
 * 时间戳字面量: TO_TIMESTAMP('YYYY-MM-DD HH24:MI:SS.FF', ...) , 带小数秒.
 * 注意 JS `Date` 只到毫秒且会丢时区; TIMESTAMP(N)/WITH TIME ZONE 的高保真应对该列单独
 * fetchAsString 取原串再包 TO_TIMESTAMP[_TZ] -- v1 先记 TODO, 此处按 Date 毫秒尽力还原.
 */
function timestampLiteral(val: unknown): string {
  const s = val instanceof Date ? formatTimestamp(val) : String(val);
  return `TO_TIMESTAMP(${quote(s)}, 'YYYY-MM-DD HH24:MI:SS.FF')`;
}

/** 二进制字面量: HEXTORAW('AABB..') ; Buffer → hex, string 去可选 0x 前缀后当 hex */
function binaryLiteral(val: unknown): string {
  let hex: string;
  if (Buffer.isBuffer(val)) {
    hex = val.toString('hex');
  } else {
    const s = String(val);
    hex = s.replace(/^0x/i, '');
  }
  return `HEXTORAW('${hex.toUpperCase()}')`;
}

const pad = (n: number, w = 2): string => String(n).padStart(w, '0');

/** 本地时间 'YYYY-MM-DD HH24:MI:SS' (与 render/value 同款, 但无毫秒) */
function formatDateTime(d: Date): string {
  const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  return `${date} ${time}`;
}

/** 本地时间 'YYYY-MM-DD HH24:MI:SS.FF' (毫秒, 3 位) */
function formatTimestamp(d: Date): string {
  return `${formatDateTime(d)}.${pad(d.getMilliseconds(), 3)}`;
}

// --- 类型判定 (按 dbTypeName 大写串) ---

function isNumericType(t: string): boolean {
  return /\b(NUMBER|NUMERIC|DECIMAL|DEC|INT|INTEGER|BIGINT|SMALLINT|TINYINT|BYTE|FLOAT|DOUBLE|REAL|BIT)\b/.test(
    t
  );
}

function isDateType(t: string): boolean {
  // 纯 DATE (TIMESTAMP 已先行拦截)
  return t === 'DATE';
}

function isTimestampType(t: string): boolean {
  return t.includes('TIMESTAMP') || t.includes('DATETIME');
}

function isBinaryType(t: string): boolean {
  return /\b(BLOB|RAW|BINARY|VARBINARY|LONGVARBINARY|IMAGE)\b/.test(t);
}


// ─── 1. Shared Banned & Null Definitions ──────────────────────────

export const BANNED_FILL_VALUES = [
  'Not Available',
  'N/A',
  'NA',
  'n.a.',
  'None',
  'null',
  'NULL',
  'nil',
  'Unknown',
  'TBD',
  'TBA',
  'Not Specified',
  'Not Provided',
  'Missing',
  'Undefined',
  '-',
  '--',
  '?',
  '',
  '0000-00-00',
  '1900-01-01',
  '1970-01-01',
  'xxx',
  'test',
  'dummy',
  'sample',
  'lorem ipsum',
] as const;

const BANNED_LOWER_SET = new Set<string>(
  BANNED_FILL_VALUES.map((v) => v.trim().toLowerCase())
);
const BANNED_STRIPPED_SET = new Set<string>(
  BANNED_FILL_VALUES.map((v) =>
    v
      .trim()
      .toLowerCase()
      .replace(/^[.,;:!?\s"']+|[.,;:!?\s"']+$/g, '')
  ).filter((s) => s.length > 0)
);

// Input null tokens: 0, "0", and "NONE" in existing input remain valid data;
// "Not Available" from an earlier fill pass IS treated as null so re-runs replace it.
const NULL_INPUT_TOKENS = new Set(['', 'null', 'na', 'n/a', 'nan', '#n/a', 'not available']);

export function isNullValue(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === 'number') return Number.isNaN(value);
  if (typeof value !== 'string') return false;
  return NULL_INPUT_TOKENS.has(value.trim().toLowerCase());
}

export function isBannedFillValue(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === 'number') return Number.isNaN(value);
  if (typeof value === 'boolean') return false;
  const raw = String(value).trim();
  const lower = raw.toLowerCase();
  if (BANNED_LOWER_SET.has(lower)) return true;
  const stripped = lower.replace(/^[.,;:!?\s"'()[\]]+|[.,;:!?\s"'()[\]]+$/g, '');
  if (stripped === '' && BANNED_LOWER_SET.has(lower)) return true;
  if (BANNED_STRIPPED_SET.has(stripped)) return true;
  if (/^lorem\s+ipsum/i.test(lower)) return true;
  if (/^(?:not\s+available|not\s+specified|not\s+provided|n\s*\/\s*a)$/i.test(stripped)) return true;
  return false;
}

export function serializeOriginalValue(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return '';
  return String(value);
}

// ─── 2. Identifier & Date Helpers ─────────────────────────────────

export const DAY_MS = 86_400_000;
const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const FULL_MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

export interface DateFormatSpec {
  layout: 'ymd' | 'dmy' | 'mdy' | 'd_mon_y' | 'mon_d_y';
  sep: string;
  padDay: number;
  padMonth: number;
  yearDigits: number;
  monthCase: 'short' | 'full';
  monthLower: boolean;
  monthUpper: boolean;
  timeSep: string;
  hasSeconds: boolean;
  hasMs: boolean;
  hasUtcZ: boolean;
}

export interface ParsedDateValue {
  utcMs: number;
  spec: DateFormatSpec;
}

export const DEFAULT_ISO_DATE_SPEC: DateFormatSpec = {
  layout: 'ymd',
  sep: '-',
  padDay: 2,
  padMonth: 2,
  yearDigits: 4,
  monthCase: 'short',
  monthLower: false,
  monthUpper: false,
  timeSep: '',
  hasSeconds: false,
  hasMs: false,
  hasUtcZ: false,
};

function monthIndexFromName(token: string): { idx: number; isFull: boolean } | null {
  const lower = token.toLowerCase();
  const sIdx = SHORT_MONTHS.findIndex((m) => m.toLowerCase() === lower);
  if (sIdx >= 0) return { idx: sIdx + 1, isFull: false };
  const fIdx = FULL_MONTHS.findIndex((m) => m.toLowerCase() === lower);
  if (fIdx >= 0) return { idx: fIdx + 1, isFull: true };
  return null;
}

function parseTimeTail(tail: string): {
  hours: number;
  mins: number;
  secs: number;
  ms: number;
  timeSep: string;
  hasSeconds: boolean;
  hasMs: boolean;
  hasUtcZ: boolean;
} | null {
  if (!tail) {
    return { hours: 0, mins: 0, secs: 0, ms: 0, timeSep: '', hasSeconds: false, hasMs: false, hasUtcZ: false };
  }
  const match = tail.match(/^([T ])(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z)?$/i);
  if (!match) return null;
  const hours = Number(match[2]);
  const mins = Number(match[3]);
  const secs = match[4] ? Number(match[4]) : 0;
  const ms = match[5] ? Number(match[5].padEnd(3, '0')) : 0;
  if (hours > 23 || mins > 59 || secs > 59) return null;
  return {
    hours,
    mins,
    secs,
    ms,
    timeSep: match[1],
    hasSeconds: Boolean(match[4]),
    hasMs: Boolean(match[5]),
    hasUtcZ: Boolean(match[6]),
  };
}

export function inferColumnDateOrder(samples: string[]): 'dmy' | 'mdy' {
  let sawFirstOver12 = false;
  let sawSecondOver12 = false;
  let sep = '-';
  for (const s of samples) {
    const m = s.trim().match(/^(\d{1,2})([-/.])(\d{1,2})\2(\d{2,4})/);
    if (!m) continue;
    sep = m[2];
    const p1 = Number(m[1]);
    const p2 = Number(m[3]);
    if (p1 > 12) sawFirstOver12 = true;
    if (p2 > 12) sawSecondOver12 = true;
  }
  if (sawFirstOver12 && !sawSecondOver12) return 'dmy';
  if (sawSecondOver12 && !sawFirstOver12) return 'mdy';
  return sep === '/' ? 'mdy' : 'dmy';
}

export function parseFormattedDate(raw: unknown, preferredOrder: 'dmy' | 'mdy' = 'dmy'): ParsedDateValue | null {
  if (raw instanceof Date && !Number.isNaN(raw.getTime())) {
    return {
      utcMs: raw.getTime(),
      spec: { ...DEFAULT_ISO_DATE_SPEC, timeSep: 'T', hasSeconds: true, hasMs: true, hasUtcZ: true },
    };
  }
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s) return null;

  const ymd = s.match(/^(\d{4})([-/.])(\d{1,2})\2(\d{1,2})([T ].*)?$/);
  if (ymd) {
    const year = Number(ymd[1]);
    const month = Number(ymd[3]);
    const day = Number(ymd[4]);
    const tail = parseTimeTail(ymd[5] || '');
    if (!tail || year < 1950 || month < 1 || month > 12 || day < 1 || day > 31) return null;
    return {
      utcMs: Date.UTC(year, month - 1, day, tail.hours, tail.mins, tail.secs, tail.ms),
      spec: {
        layout: 'ymd',
        sep: ymd[2],
        padDay: ymd[4].length >= 2 ? 2 : 1,
        padMonth: ymd[3].length >= 2 ? 2 : 1,
        yearDigits: 4,
        monthCase: 'short',
        monthLower: false,
        monthUpper: false,
        timeSep: tail.timeSep,
        hasSeconds: tail.hasSeconds,
        hasMs: tail.hasMs,
        hasUtcZ: tail.hasUtcZ,
      },
    };
  }

  const dmyOrMdy = s.match(/^(\d{1,2})([-/.])(\d{1,2})\2(\d{2,4})([T ].*)?$/);
  if (dmyOrMdy) {
    const p1 = Number(dmyOrMdy[1]);
    const p2 = Number(dmyOrMdy[3]);
    let year = Number(dmyOrMdy[4]);
    const yearDigits = dmyOrMdy[4].length;
    if (yearDigits === 2) year += year >= 70 ? 1900 : 2000;
    const tail = parseTimeTail(dmyOrMdy[5] || '');
    if (!tail || year < 1950) return null;
    const order: 'dmy' | 'mdy' =
      p1 > 12 && p2 <= 12 ? 'dmy' : p2 > 12 && p1 <= 12 ? 'mdy' : preferredOrder;
    const day = order === 'dmy' ? p1 : p2;
    const month = order === 'dmy' ? p2 : p1;
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    return {
      utcMs: Date.UTC(year, month - 1, day, tail.hours, tail.mins, tail.secs, tail.ms),
      spec: {
        layout: order,
        sep: dmyOrMdy[2],
        padDay: (order === 'dmy' ? dmyOrMdy[1] : dmyOrMdy[3]).length >= 2 ? 2 : 1,
        padMonth: (order === 'dmy' ? dmyOrMdy[3] : dmyOrMdy[1]).length >= 2 ? 2 : 1,
        yearDigits,
        monthCase: 'short',
        monthLower: false,
        monthUpper: false,
        timeSep: tail.timeSep,
        hasSeconds: tail.hasSeconds,
        hasMs: tail.hasMs,
        hasUtcZ: tail.hasUtcZ,
      },
    };
  }

  const dMonY = s.match(/^(\d{1,2})([\s-])([A-Za-z]{3,9})\2(\d{2,4})([T ].*)?$/);
  if (dMonY) {
    const day = Number(dMonY[1]);
    const monInfo = monthIndexFromName(dMonY[3]);
    let year = Number(dMonY[4]);
    const yearDigits = dMonY[4].length;
    if (yearDigits === 2) year += year >= 70 ? 1900 : 2000;
    const tail = parseTimeTail(dMonY[5] || '');
    if (!monInfo || !tail || year < 1950 || day < 1 || day > 31) return null;
    return {
      utcMs: Date.UTC(year, monInfo.idx - 1, day, tail.hours, tail.mins, tail.secs, tail.ms),
      spec: {
        layout: 'd_mon_y',
        sep: dMonY[2],
        padDay: dMonY[1].length >= 2 ? 2 : 1,
        padMonth: 2,
        yearDigits,
        monthCase: monInfo.isFull ? 'full' : 'short',
        monthLower: dMonY[3] === dMonY[3].toLowerCase(),
        monthUpper: dMonY[3] === dMonY[3].toUpperCase(),
        timeSep: tail.timeSep,
        hasSeconds: tail.hasSeconds,
        hasMs: tail.hasMs,
        hasUtcZ: tail.hasUtcZ,
      },
    };
  }

  const monDY = s.match(/^([A-Za-z]{3,9})\s+(\d{1,2}),\s*(\d{2,4})([T ].*)?$/);
  if (monDY) {
    const monInfo = monthIndexFromName(monDY[1]);
    const day = Number(monDY[2]);
    let year = Number(monDY[3]);
    const yearDigits = monDY[3].length;
    if (yearDigits === 2) year += year >= 70 ? 1900 : 2000;
    const tail = parseTimeTail(monDY[4] || '');
    if (!monInfo || !tail || year < 1950 || day < 1 || day > 31) return null;
    return {
      utcMs: Date.UTC(year, monInfo.idx - 1, day, tail.hours, tail.mins, tail.secs, tail.ms),
      spec: {
        layout: 'mon_d_y',
        sep: ' ',
        padDay: monDY[2].length >= 2 ? 2 : 1,
        padMonth: 2,
        yearDigits,
        monthCase: monInfo.isFull ? 'full' : 'short',
        monthLower: monDY[1] === monDY[1].toLowerCase(),
        monthUpper: monDY[1] === monDY[1].toUpperCase(),
        timeSep: tail.timeSep,
        hasSeconds: tail.hasSeconds,
        hasMs: tail.hasMs,
        hasUtcZ: tail.hasUtcZ,
      },
    };
  }

  return null;
}

export function formatUtcDateWithSpec(utcMs: number, spec: DateFormatSpec): string {
  const d = new Date(utcMs);
  const yearFull = d.getUTCFullYear();
  const yearStr = spec.yearDigits === 2 ? String(yearFull % 100).padStart(2, '0') : String(yearFull);
  const monthIdx = d.getUTCMonth();
  const monthNum = String(monthIdx + 1).padStart(spec.padMonth, '0');
  const dayStr = String(d.getUTCDate()).padStart(spec.padDay, '0');

  let monthName = spec.monthCase === 'full' ? FULL_MONTHS[monthIdx] : SHORT_MONTHS[monthIdx];
  if (spec.monthLower) monthName = monthName.toLowerCase();
  else if (spec.monthUpper) monthName = monthName.toUpperCase();

  let datePart = '';
  if (spec.layout === 'ymd') datePart = `${yearStr}${spec.sep}${monthNum}${spec.sep}${dayStr}`;
  else if (spec.layout === 'dmy') datePart = `${dayStr}${spec.sep}${monthNum}${spec.sep}${yearStr}`;
  else if (spec.layout === 'mdy') datePart = `${monthNum}${spec.sep}${dayStr}${spec.sep}${yearStr}`;
  else if (spec.layout === 'd_mon_y') datePart = `${dayStr}${spec.sep}${monthName}${spec.sep}${yearStr}`;
  else datePart = `${monthName} ${dayStr}, ${yearStr}`;

  if (!spec.timeSep) return datePart;
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  let timePart = `${spec.timeSep}${hh}:${mm}`;
  if (spec.hasSeconds) {
    const ss = String(d.getUTCSeconds()).padStart(2, '0');
    timePart += `:${ss}`;
    if (spec.hasMs) {
      timePart += `.${String(d.getUTCMilliseconds()).padStart(3, '0')}`;
    }
  }
  if (spec.hasUtcZ) timePart += 'Z';
  return datePart + timePart;
}

export function formatSpecDescription(spec: DateFormatSpec): string {
  const base =
    spec.layout === 'ymd'
      ? `yyyy${spec.sep}mm${spec.sep}dd`
      : spec.layout === 'dmy'
      ? `dd${spec.sep}mm${spec.sep}yyyy`
      : spec.layout === 'mdy'
      ? `mm${spec.sep}dd${spec.sep}yyyy`
      : spec.layout === 'd_mon_y'
      ? `dd${spec.sep}MMM${spec.sep}yyyy`
      : 'MMM dd, yyyy';
  return spec.timeSep ? `${base}${spec.timeSep}HH:mm` : base;
}

export function splitIdentifierWords(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_\-.]+/g, ' ')
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
}

export function parseNumberStrict(value: unknown): { num: number; decimals: number; isString: boolean } | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    const str = String(value);
    const dot = str.indexOf('.');
    return { num: value, decimals: dot >= 0 ? str.length - dot - 1 : 0, isString: false };
  }
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^0\d+$/.test(trimmed)) return null;
  const cleaned = trimmed.replace(/,/g, '');
  if (!/^-?\d+(?:\.\d+)?$/.test(cleaned)) return null;
  const num = Number(cleaned);
  if (!Number.isFinite(num)) return null;
  const dot = cleaned.indexOf('.');
  return { num, decimals: dot >= 0 ? cleaned.length - dot - 1 : 0, isString: true };
}

export function hashString(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function seededUnitFloat(key: string): number {
  let a = hashString(key) || 1;
  a |= 0;
  a = (a + 0x6d2b79f5) | 0;
  let t = Math.imul(a ^ (a >>> 15), 1 | a);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

// ─── 3. Column Profiling ──────────────────────────────────────────

export type SemanticColumnKind =
  | 'pk_id'
  | 'fk_id'
  | 'date'
  | 'number'
  | 'boolean'
  | 'email'
  | 'phone'
  | 'gstin'
  | 'pan'
  | 'tax_reg'
  | 'pincode'
  | 'address'
  | 'city'
  | 'state'
  | 'country'
  | 'notes'
  | 'description'
  | 'name'
  | 'code'
  | 'category'
  | 'text';

export interface ColumnProfile {
  tableName: string;
  columnName: string;
  columnWords: string[];
  declaredType: string;
  maxLength?: number;
  nullable: boolean;
  unique: boolean;
  isPrimaryKey: boolean;
  isForeignKey: boolean;
  fkTarget?: { parentTable: string; parentColumn: string; validIdsCount: number };
  inferredKind: SemanticColumnKind;
  distinctSamples: string[];
  domainValues: unknown[];
  distinctCount: number;
  nonNullCount: number;
  minNum?: number;
  maxNum?: number;
  decimals: number;
  allNonNegative: boolean;
  isStringNumeric: boolean;
  dateSpec: DateFormatSpec;
  dateOrder: 'dmy' | 'mdy';
  minDate?: string;
  maxDate?: string;
  formatPattern: string;
  relatedColumns: string[];
  indianContext: boolean;
  isEmptyColumn: boolean;
}

export interface SchemaColumnMeta {
  name: string;
  declaredType: string;
  maxLength?: number;
  nullable: boolean;
  unique: boolean;
  primary: boolean;
  foreign: boolean;
  fkTarget?: { parentTable: string; parentColumn: string; validIdsCount: number };
}

function detectFormatPattern(kind: SemanticColumnKind, samples: string[], dateSpec: DateFormatSpec): string {
  if (kind === 'date') return formatSpecDescription(dateSpec);
  if (kind === 'email') return 'local.name@company.com';
  if (kind === 'gstin') return '15-char GSTIN (27AABCU9603R1ZM)';
  if (kind === 'pan') return '10-char PAN (ABCDE1234F)';
  if (kind === 'phone') {
    const first = samples.find((s) => /\d{7,}/.test(s));
    if (first?.includes('+91')) return '+91-XXXXXXXXXX';
    if (first?.includes('+1')) return '+1-XXX-XXX-XXXX';
    return first ? first.replace(/\d/g, 'X') : '+91-98XXXXXXXX';
  }
  if (kind === 'pk_id' || kind === 'code') {
    const m = samples[0]?.match(/^([A-Za-z_-]+)(\d+)$/);
    if (m) return `${m[1]}${'0'.repeat(m[2].length)}`;
  }
  return kind;
}

export function isUniqueRequiredForProfile(profile: ColumnProfile): boolean {
  if (profile.unique || profile.isPrimaryKey) return true;
  return (
    profile.inferredKind === 'notes' ||
    profile.inferredKind === 'description' ||
    profile.inferredKind === 'email' ||
    profile.inferredKind === 'phone' ||
    profile.inferredKind === 'address' ||
    profile.inferredKind === 'gstin' ||
    profile.inferredKind === 'pan' ||
    profile.inferredKind === 'tax_reg' ||
    profile.inferredKind === 'code' ||
    profile.inferredKind === 'date' ||
    (profile.inferredKind === 'name' && profile.nonNullCount === 0) ||
    (profile.inferredKind === 'text' && profile.distinctCount > 30)
  );
}

export function buildColumnProfile(params: {
  tableName: string;
  columnName: string;
  schemaMeta?: SchemaColumnMeta;
  allColumns: string[];
  rows: Record<string, unknown>[];
  tableDateSpec?: DateFormatSpec;
  indianContext: boolean;
}): ColumnProfile {
  const { tableName, columnName, schemaMeta, allColumns, rows, tableDateSpec, indianContext } = params;
  const words = splitIdentifierWords(columnName);
  const wordSet = new Set(words);
  const declaredType = schemaMeta?.declaredType || 'string';
  const declaredLower = declaredType.toLowerCase();

  const distinctStrs: string[] = [];
  const distinctSeen = new Set<string>();
  const freqMap = new Map<string, { val: unknown; count: number }>();
  const rawSamplesForDate: string[] = [];

  let nonNullCount = 0;
  let numCount = 0;
  let boolCount = 0;
  let emailCount = 0;
  let phoneCount = 0;
  let minNum = Infinity;
  let maxNum = -Infinity;
  let maxDecimals = 0;
  let allNonNegative = true;
  let isStringNumeric = false;

  for (let r = 0; r < rows.length; r++) {
    const v = rows[r]?.[columnName];
    if (isNullValue(v)) continue;
    nonNullCount += 1;
    const s = String(v).trim();
    if (!distinctSeen.has(s)) {
      distinctSeen.add(s);
      if (distinctStrs.length < 30) distinctStrs.push(s);
    }
    const prev = freqMap.get(s);
    freqMap.set(s, { val: v, count: (prev?.count || 0) + 1 });
    if (rawSamplesForDate.length < 30 && typeof v === 'string') rawSamplesForDate.push(s);

    const np = parseNumberStrict(v);
    if (np !== null) {
      numCount += 1;
      if (np.num < minNum) minNum = np.num;
      if (np.num > maxNum) maxNum = np.num;
      if (np.decimals > maxDecimals) maxDecimals = np.decimals;
      if (np.num < 0) allNonNegative = false;
      if (np.isString) isStringNumeric = true;
    }
    if (typeof v === 'boolean' || /^(?:true|false|yes|no)$/i.test(s)) boolCount += 1;
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) emailCount += 1;
    if (/^\+?\d[\d\s\-()]{6,15}\d$/.test(s) && s.replace(/\D/g, '').length >= 7) phoneCount += 1;
  }

  const dateOrder = inferColumnDateOrder(rawSamplesForDate);
  let dateCount = 0;
  let detectedDateSpec: DateFormatSpec | undefined;
  let minDateMs = Infinity;
  let maxDateMs = -Infinity;
  let minDateStr: string | undefined;
  let maxDateStr: string | undefined;

  const checkDateLimit = Math.min(distinctStrs.length, 25);
  for (let i = 0; i < checkDateLimit; i++) {
    const parsed = parseFormattedDate(distinctStrs[i], dateOrder);
    if (parsed) {
      dateCount += 1;
      if (!detectedDateSpec) detectedDateSpec = parsed.spec;
      if (parsed.utcMs < minDateMs) {
        minDateMs = parsed.utcMs;
        minDateStr = distinctStrs[i];
      }
      if (parsed.utcMs > maxDateMs) {
        maxDateMs = parsed.utcMs;
        maxDateStr = distinctStrs[i];
      }
    }
  }

  const sortedDomain = [...freqMap.values()].sort((a, b) => b.count - a.count);
  const top5Count = sortedDomain.slice(0, 5).reduce((sum, x) => sum + x.count, 0);
  const top5Ratio = nonNullCount > 0 ? top5Count / nonNullCount : 0;

  let inferredKind: SemanticColumnKind = 'text';
  if (schemaMeta?.foreign) {
    inferredKind = 'fk_id';
  } else if (schemaMeta?.primary) {
    inferredKind = 'pk_id';
  } else if (
    wordSet.has('date') ||
    wordSet.has('dob') ||
    wordSet.has('timestamp') ||
    /(?:^|_)(?:date|at|expiry|registered|established|issued)(?:$|_)/i.test(columnName) ||
    /date|time/.test(declaredLower) ||
    (checkDateLimit > 0 && dateCount / checkDateLimit >= 0.8)
  ) {
    inferredKind = 'date';
  } else if (wordSet.has('gstin') || (wordSet.has('gst') && (wordSet.has('no') || wordSet.has('number') || wordSet.has('id')))) {
    inferredKind = 'gstin';
  } else if (wordSet.has('pan') || /^(?:pan_no|pan_number)$/i.test(columnName)) {
    inferredKind = 'pan';
  } else if (/vat|tax_id|tax_no|tax_number|tin|ein|registration_no|registration_number/i.test(columnName)) {
    inferredKind = 'tax_reg';
  } else if (wordSet.has('email') || (nonNullCount > 0 && emailCount / nonNullCount >= 0.7)) {
    inferredKind = 'email';
  } else if (wordSet.has('phone') || wordSet.has('mobile') || wordSet.has('tel') || /^(?:contact_no|fax)$/i.test(columnName) || (nonNullCount > 0 && phoneCount / nonNullCount >= 0.7 && !/amount|price|qty|total|count|id/i.test(columnName))) {
    inferredKind = 'phone';
  } else if (wordSet.has('pincode') || wordSet.has('postal') || wordSet.has('zip')) {
    inferredKind = 'pincode';
  } else if (/bool/.test(declaredLower) || (nonNullCount > 0 && boolCount / nonNullCount >= 0.9)) {
    inferredKind = 'boolean';
  } else if (/int|float|double|decimal|numeric|number|real|money|currency/.test(declaredLower) || (nonNullCount > 0 && numCount / nonNullCount >= 0.9)) {
    inferredKind = 'number';
  } else if (wordSet.has('notes') || wordSet.has('note') || wordSet.has('remarks') || wordSet.has('remark') || wordSet.has('comments') || wordSet.has('comment')) {
    inferredKind = 'notes';
  } else if (wordSet.has('description') || wordSet.has('desc') || wordSet.has('summary') || wordSet.has('details')) {
    inferredKind = 'description';
  } else if (wordSet.has('address') || wordSet.has('street') || wordSet.has('line1') || wordSet.has('line2')) {
    inferredKind = 'address';
  } else if (wordSet.has('city') || wordSet.has('town')) {
    inferredKind = 'city';
  } else if (wordSet.has('state') || wordSet.has('province')) {
    inferredKind = 'state';
  } else if (wordSet.has('country') || wordSet.has('nation')) {
    inferredKind = 'country';
  } else if (wordSet.has('name') || wordSet.has('title') || wordSet.has('vendor') || wordSet.has('supplier') || wordSet.has('company')) {
    inferredKind = 'name';
  } else if (/^(?:id|.*_id|code|.*_code|.*_no|.*_number)$/i.test(columnName)) {
    inferredKind = 'code';
  } else if (
    /^(?:status|state|category|type|currency|country|region|tier|priority|method|unit|flag|grade|channel|payment_method)$/i.test(columnName) ||
    (nonNullCount > 0 && (distinctSeen.size <= 30 || top5Ratio >= 0.8))
  ) {
    inferredKind = 'category';
  }

  const finalDateSpec = detectedDateSpec || tableDateSpec || DEFAULT_ISO_DATE_SPEC;
  const relatedColumns = allColumns
    .filter(
      (c) =>
        c !== columnName &&
        /(?:id|name|title|company|supplier|customer|product|item|country|state|city|status|type|category|date|created|qty|quantity|price|amount|total)$/i.test(c)
    )
    .slice(0, 6);

  return {
    tableName,
    columnName,
    columnWords: words,
    declaredType,
    maxLength: schemaMeta?.maxLength,
    nullable: schemaMeta?.nullable ?? true,
    unique: schemaMeta?.unique ?? false,
    isPrimaryKey: Boolean(schemaMeta?.primary),
    isForeignKey: Boolean(schemaMeta?.foreign),
    fkTarget: schemaMeta?.fkTarget,
    inferredKind,
    distinctSamples: distinctStrs,
    domainValues: sortedDomain.map((d) => d.val),
    distinctCount: distinctSeen.size,
    nonNullCount,
    minNum: Number.isFinite(minNum) ? minNum : undefined,
    maxNum: Number.isFinite(maxNum) ? maxNum : undefined,
    decimals: maxDecimals,
    allNonNegative,
    isStringNumeric,
    dateSpec: finalDateSpec,
    dateOrder,
    minDate: minDateStr,
    maxDate: maxDateStr,
    formatPattern: detectFormatPattern(inferredKind, distinctStrs, finalDateSpec),
    relatedColumns,
    indianContext,
    isEmptyColumn: nonNullCount === 0,
  };
}

export function detectIndianContext(rows: Record<string, unknown>[]): boolean {
  const limit = Math.min(rows.length, 40);
  for (let r = 0; r < limit; r++) {
    const row = rows[r];
    if (!row) continue;
    for (const v of Object.values(row)) {
      if (typeof v !== 'string') continue;
      if (/\b(?:india|inr|maharashtra|karnataka|tamil\s*nadu|delhi|gujarat|telangana|bengaluru|mumbai|chennai|hyderabad|pune|\+91)\b/i.test(v)) {
        return true;
      }
      if (/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(v.trim())) return true;
    }
  }
  return false;
}

// ─── 4. Industry-Standard Generators (No Placeholder Values) ──────

const RECEIPT_OPENINGS = [
  'Received in full',
  'Consignment accepted at receiving dock',
  'Delivery checked and logged',
  'Shipment verified against purchase order',
  'Palletized cargo unloaded cleanly',
  'Inbound lot inspected by QA',
  'Batch received with packing slip',
  'Partial carton inspection passed',
  'Warehouse intake completed on schedule',
  'Goods counted at bay',
  'Supplier delivery cleared security gate',
  'Standard receiving audit completed',
  'Stock moved to staging zone',
  'Packaging integrity confirmed on arrival',
  'Freight manifest reconciled without discrepancy',
  'Cartons scanned into inventory queue',
];

const RECEIPT_DETAILS = [
  'seal and outer packaging intact',
  'barcodes scanned cleanly into ERP',
  'moisture and temperature check passed',
  'short 1 unit noted for backorder credit',
  '2 outer cartons scuffed, contents undamaged',
  'supplier notified for minor label mismatch',
  'balance quantity scheduled for next dispatch',
  'certificate of analysis attached on file',
  'weight tolerance verified within spec',
  'placed on hold pending lab sign-off',
  'cleared directly for primary bin putaway',
  'supervisor sign-off recorded in logbook',
];

const GENERAL_OPENINGS = [
  'Verified during routine data audit',
  'Confirmed against active master record',
  'Reviewed by operations team',
  'Standard compliance check completed',
  'Updated from supplier onboarding dossier',
  'Cross-checked with finance ledger',
  'Approved under current fiscal policy',
  'Validated with regional branch office',
  'Reconciled in quarterly review cycle',
  'Logged after vendor confirmation call',
  'Checked for statutory registration alignment',
  'Archived with supporting documentation',
];

const GENERAL_DETAILS = [
  'no exceptions flagged',
  'renewed for current accounting period',
  'documentation filed in compliance repository',
  'awaiting next annual audit window',
  'matched to primary tax registration',
  'billing terms confirmed with accounts team',
  'contact details verified with representative',
  'approved for active procurement workflow',
  'delivery window confirmed with logistics',
  'master tariff code aligned cleanly',
];

const DOMAIN_LOCATIONS_IN = [
  { city: 'Mumbai', state: 'Maharashtra', stateCode: '27', pin: '400001' },
  { city: 'Bengaluru', state: 'Karnataka', stateCode: '29', pin: '560001' },
  { city: 'Chennai', state: 'Tamil Nadu', stateCode: '33', pin: '600001' },
  { city: 'Hyderabad', state: 'Telangana', stateCode: '36', pin: '500001' },
  { city: 'Pune', state: 'Maharashtra', stateCode: '27', pin: '411001' },
  { city: 'Ahmedabad', state: 'Gujarat', stateCode: '24', pin: '380001' },
  { city: 'New Delhi', state: 'Delhi', stateCode: '07', pin: '110001' },
  { city: 'Kolkata', state: 'West Bengal', stateCode: '19', pin: '700001' },
];

const DOMAIN_LOCATIONS_GLOBAL = [
  { city: 'Austin', state: 'Texas', stateCode: '48', pin: '78701' },
  { city: 'Chicago', state: 'Illinois', stateCode: '17', pin: '60601' },
  { city: 'Seattle', state: 'Washington', stateCode: '53', pin: '98101' },
  { city: 'Boston', state: 'Massachusetts', stateCode: '25', pin: '02108' },
  { city: 'Atlanta', state: 'Georgia', stateCode: '13', pin: '30303' },
  { city: 'Denver', state: 'Colorado', stateCode: '08', pin: '80202' },
];

const FIRST_NAMES = [
  'Aarav', 'Priya', 'Vikram', 'Neha', 'Rohan', 'Ananya', 'Siddharth', 'Kavita',
  'Arjun', 'Meera', 'Karthik', 'Divya', 'Rahul', 'Sneha', 'Nikhil', 'Pooja',
];
const LAST_NAMES = [
  'Sharma', 'Patel', 'Reddy', 'Iyer', 'Nair', 'Kulkarni', 'Verma', 'Mehta',
  'Joshi', 'Kapoor', 'Rao', 'Gupta', 'Desai', 'Menon', 'Sinha', 'Bhat',
];
const STREET_NAMES = [
  'MG Road', 'Brigade Road', 'Indiranagar 100 Feet Road', 'Park Street', 'Anna Salai',
  'Bandra Kurla Complex', 'Jubilee Hills Road', 'SG Highway', 'Connaught Place',
  'Commercial Street', 'Ring Road', 'Industrial Estate Phase II',
];
const COMPANY_BASES = [
  'Apex Industrial Supplies', 'Meridian Logistics', 'Vanguard Precision', 'Crestline Components',
  'zenith Packaging', 'Atlas Distribution', 'Surya Manufacturing', 'Horizon Freight',
  'Bharat Engineering', 'Pinnacle Traders', 'Orion Materials', 'Kaveri Metals',
];
const DEFAULT_CATEGORIES = ['Standard', 'Operations', 'Procurement', 'Logistics', 'Inventory'];
const DEFAULT_STATUSES = ['Approved', 'Completed', 'Verified', 'Active', 'Received'];

function rowAnchorName(row: Record<string, unknown> | undefined): string {
  if (!row) return '';
  for (const [k, v] of Object.entries(row)) {
    if (isNullValue(v)) continue;
    if (/^(?:name|full_name|contact_name|company_name|supplier_name|customer_name|first_name|title)$/i.test(k)) {
      return String(v).trim();
    }
  }
  return '';
}

function clampTextLength(text: string, maxLength?: number): string {
  if (!maxLength || maxLength <= 0 || text.length <= maxLength) return text;
  return text.slice(0, maxLength).trim() || text.slice(0, maxLength);
}

function generateBusinessNote(profile: ColumnProfile, row: Record<string, unknown> | undefined, attemptSalt: number): string {
  const hay = `${profile.tableName} ${profile.columnName}`.toLowerCase();
  const isReceipt = /receipt|grn|shipment|delivery|inbound|warehouse|goods/.test(hay);
  const openings = isReceipt ? RECEIPT_OPENINGS : GENERAL_OPENINGS;
  const details = isReceipt ? RECEIPT_DETAILS : GENERAL_DETAILS;

  const h1 = hashString(`${profile.tableName}|${profile.columnName}|open|${attemptSalt}`);
  const h2 = hashString(`${profile.tableName}|${profile.columnName}|det|${attemptSalt}`);
  const oIdx = h1 % openings.length;
  const dIdx = h2 % details.length;

  let refTag = '';
  if (row) {
    for (const col of profile.relatedColumns) {
      const val = row[col];
      if (!isNullValue(val) && /code|number|status|city|name|id$/i.test(col)) {
        const s = String(val).trim();
        if (s.length <= 24) {
          refTag = ` (ref ${s})`;
          break;
        }
      }
    }
  }
  if (!refTag && attemptSalt > 0) {
    const bayNum = (h1 % 18) + 1;
    const lotCode = String.fromCharCode(65 + (h2 % 26)) + String((h1 % 90) + 10);
    refTag = isReceipt ? ` at Dock-${bayNum} [${lotCode}]` : ` [${lotCode}-${bayNum}]`;
  }

  return clampTextLength(`${openings[oIdx]}, ${details[dIdx]}${refTag}.`, profile.maxLength);
}

function findRowDateBounds(
  profile: ColumnProfile,
  row: Record<string, unknown> | undefined
): { minUtcMs: number; maxUtcMs: number } {
  // Sensible fiscal range 2016-01-05 to 2025-12-20
  let minUtcMs = Date.UTC(2016, 0, 5);
  let maxUtcMs = Date.UTC(2025, 11, 20);
  if (!row) return { minUtcMs, maxUtcMs };

  const targetLower = profile.columnName.toLowerCase();
  const targetIsBeforeCreated = /registration|established|founded|incorporation|start|birth/.test(targetLower);
  const targetIsAfterCreated = /expiry|expire|due|closing|end|delivery|shipped|approved/.test(targetLower);

  for (const [k, v] of Object.entries(row)) {
    if (k === profile.columnName || isNullValue(v)) continue;
    if (!/(?:date|at|created|updated|issued|received|ordered)/i.test(k)) continue;
    const parsed = parseFormattedDate(v, profile.dateOrder);
    if (!parsed) continue;
    if (targetIsBeforeCreated && /created|updated|receipt|invoice|order|expiry|closing/.test(k.toLowerCase())) {
      maxUtcMs = Math.min(maxUtcMs, parsed.utcMs - DAY_MS);
    } else if (targetIsAfterCreated && /created|start|order|receipt|invoice|manufacturing/.test(k.toLowerCase())) {
      minUtcMs = Math.max(minUtcMs, parsed.utcMs + DAY_MS);
      maxUtcMs = Math.max(minUtcMs + 365 * DAY_MS, maxUtcMs);
    }
  }
  if (minUtcMs >= maxUtcMs) {
    minUtcMs = maxUtcMs - 365 * DAY_MS;
  }
  return { minUtcMs, maxUtcMs };
}

function generateGstin(stateCode: string, salt: number): string {
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const l = (n: number) => letters[(n + salt) % 26];
  const digits = String(1000 + ((salt * 7919) % 9000)).padStart(4, '0');
  const check = letters[(salt * 31) % 26];
  return `${stateCode}${l(1)}${l(3)}${l(5)}C${l(7)}${digits}${l(9)}1Z${check}`;
}

function generatePan(salt: number): string {
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const l = (n: number) => letters[(n + salt) % 26];
  const digits = String(1000 + ((salt * 6131) % 9000)).padStart(4, '0');
  return `${l(0)}${l(2)}${l(4)}P${l(6)}${digits}${l(8)}`;
}

/**
 * Generates a realistic, type-safe, non-banned value for any column.
 * Guarantees no value in BANNED_FILL_VALUES is ever returned, and enforces
 * uniqueness via `usedValues` for columns that require unique entries.
 */
export function generateRealisticColumnValue(
  profile: ColumnProfile,
  row: Record<string, unknown> | undefined,
  rowIndex: number,
  usedValues: Set<string>,
  validParentIds?: unknown[]
): unknown {
  const mustBeUnique = isUniqueRequiredForProfile(profile);
  const locs = profile.indianContext ? DOMAIN_LOCATIONS_IN : DOMAIN_LOCATIONS_GLOBAL;

  for (let attempt = 0; attempt < 200; attempt++) {
    const salt = hashString(`${profile.tableName}|${profile.columnName}|${rowIndex}|${attempt}`);
    let candidate: unknown;

    switch (profile.inferredKind) {
      case 'fk_id': {
        if (validParentIds && validParentIds.length > 0) {
          candidate = validParentIds[(rowIndex + attempt) % validParentIds.length];
        } else if (profile.domainValues.length > 0) {
          candidate = profile.domainValues[(rowIndex + attempt) % profile.domainValues.length];
        } else {
          candidate = `REF-${String(rowIndex + attempt + 1).padStart(4, '0')}`;
        }
        break;
      }
      case 'pk_id':
      case 'code': {
        const prefixMatch = profile.distinctSamples[0]?.match(/^([A-Za-z_-]+)(\d+)$/);
        if (prefixMatch) {
          const width = prefixMatch[2].length;
          candidate = `${prefixMatch[1]}${String(rowIndex + attempt + 1001).padStart(width, '0')}`;
        } else {
          const prefix = profile.columnName.replace(/[^A-Za-z]/g, '').slice(0, 3).toUpperCase() || 'REC';
          candidate = `${prefix}-${String(rowIndex + attempt + 1001).padStart(5, '0')}`;
        }
        break;
      }
      case 'date': {
        const { minUtcMs, maxUtcMs } = findRowDateBounds(profile, row);
        const spanDays = Math.max(1, Math.floor((maxUtcMs - minUtcMs) / DAY_MS));
        const offsetDays = (rowIndex * 11 + attempt * 17 + (salt % spanDays)) % spanDays;
        const chosenMs = minUtcMs + offsetDays * DAY_MS;
        candidate = formatUtcDateWithSpec(chosenMs, profile.dateSpec);
        break;
      }
      case 'number': {
        const lo = profile.minNum ?? 1;
        const hi = profile.maxNum ?? 1000;
        const safeLo = profile.allNonNegative && lo < 0 ? 0 : lo;
        const safeHi = Math.max(safeLo, hi);
        const u = seededUnitFloat(`${profile.tableName}|${profile.columnName}|${rowIndex}|${attempt}`);
        if (profile.decimals === 0) {
          const span = Math.floor(safeHi) - Math.ceil(safeLo) + 1;
          const n = span > 1 ? Math.ceil(safeLo) + Math.floor(u * span) : Math.round(safeLo);
          candidate = profile.isStringNumeric ? String(n) : n;
        } else {
          const n = Number((safeLo + u * (safeHi - safeLo)).toFixed(profile.decimals));
          candidate = profile.isStringNumeric ? n.toFixed(profile.decimals) : n;
        }
        break;
      }
      case 'boolean': {
        candidate = (rowIndex + attempt) % 2 === 0;
        break;
      }
      case 'email': {
        const anchor = rowAnchorName(row);
        const slug = anchor
          ? anchor.toLowerCase().replace(/[^a-z0-9]+/g, '.').replace(/^\.+|\.+$/g, '')
          : `${FIRST_NAMES[salt % FIRST_NAMES.length].toLowerCase()}.${LAST_NAMES[(salt >> 3) % LAST_NAMES.length].toLowerCase()}`;
        const existingDomain = profile.distinctSamples
          .find((s) => s.includes('@'))
          ?.split('@')[1] || 'enterprise-ops.com';
        const suffix = attempt === 0 && !usedValues.has(`${slug}@${existingDomain}`.toLowerCase()) ? '' : `.${rowIndex + attempt + 1}`;
        candidate = clampTextLength(`${slug || 'contact'}${suffix}@${existingDomain}`, profile.maxLength);
        break;
      }
      case 'phone': {
        const tail = String(10000000 + ((salt + rowIndex * 977 + attempt * 131) % 89999999));
        if (profile.indianContext || profile.formatPattern.includes('+91')) {
          const prefixDigit = ['9', '8', '7'][salt % 3];
          candidate = `+91-${prefixDigit}8${tail}`;
        } else {
          const area = 210 + (salt % 700);
          candidate = `+1-${area}-${tail.slice(0, 3)}-${tail.slice(3, 7)}`;
        }
        break;
      }
      case 'gstin': {
        const loc = locs[salt % locs.length];
        candidate = generateGstin(loc.stateCode, salt + attempt * 37 + rowIndex);
        break;
      }
      case 'pan': {
        candidate = generatePan(salt + attempt * 41 + rowIndex);
        break;
      }
      case 'tax_reg': {
        candidate = `TIN-${locs[salt % locs.length].stateCode}-${String(100000 + ((salt + attempt * 97 + rowIndex) % 899999))}`;
        break;
      }
      case 'pincode': {
        candidate = locs[(rowIndex + attempt) % locs.length].pin;
        break;
      }
      case 'city': {
        candidate = profile.domainValues.length > 0
          ? profile.domainValues[(rowIndex + attempt) % profile.domainValues.length]
          : locs[(rowIndex + attempt) % locs.length].city;
        break;
      }
      case 'state': {
        candidate = profile.domainValues.length > 0
          ? profile.domainValues[(rowIndex + attempt) % profile.domainValues.length]
          : locs[(rowIndex + attempt) % locs.length].state;
        break;
      }
      case 'country': {
        candidate = profile.domainValues.length > 0
          ? profile.domainValues[(rowIndex + attempt) % profile.domainValues.length]
          : profile.indianContext
          ? 'India'
          : 'United States';
        break;
      }
      case 'address': {
        const loc = locs[(rowIndex + attempt) % locs.length];
        const street = STREET_NAMES[(salt + attempt) % STREET_NAMES.length];
        const num = ((salt + rowIndex * 13 + attempt) % 890) + 12;
        candidate = clampTextLength(`${num}, ${street}, ${loc.city}, ${loc.state} ${loc.pin}`, profile.maxLength);
        break;
      }
      case 'notes': {
        candidate = generateBusinessNote(profile, row, rowIndex * 31 + attempt * 97);
        break;
      }
      case 'description': {
        const anchor = rowAnchorName(row) || `${profile.tableName} Entry`;
        const detail = GENERAL_DETAILS[(salt + attempt) % GENERAL_DETAILS.length];
        candidate = clampTextLength(`${anchor} — ${detail} (${locs[salt % locs.length].city} unit #${rowIndex + attempt + 1})`, profile.maxLength);
        break;
      }
      case 'name': {
        const isCompany = /company|supplier|vendor|merchant|partner|org/i.test(`${profile.tableName} ${profile.columnName}`);
        if (isCompany) {
          const base = COMPANY_BASES[(salt + attempt) % COMPANY_BASES.length];
          const suffix = ['Pvt Ltd', 'LLP', 'Enterprises', 'Corp', 'Industries'][(rowIndex + attempt) % 5];
          const raw = `${base.replace(/^[a-z]/, (c) => c.toUpperCase())} ${suffix} (${locs[salt % locs.length].city})`;
          candidate = clampTextLength(raw, profile.maxLength);
        } else {
          const fn = FIRST_NAMES[(salt + rowIndex) % FIRST_NAMES.length];
          const ln = LAST_NAMES[((salt >> 4) + attempt) % LAST_NAMES.length];
          const mid = attempt > 0 ? ` ${String.fromCharCode(65 + (attempt % 26))}.` : '';
          candidate = clampTextLength(`${fn}${mid} ${ln}`, profile.maxLength);
        }
        break;
      }
      case 'category': {
        if (profile.domainValues.length > 0) {
          candidate = profile.domainValues[(rowIndex + attempt) % profile.domainValues.length];
        } else if (/status|state/i.test(profile.columnName)) {
          candidate = DEFAULT_STATUSES[(rowIndex + attempt) % DEFAULT_STATUSES.length];
        } else {
          candidate = DEFAULT_CATEGORIES[(rowIndex + attempt) % DEFAULT_CATEGORIES.length];
        }
        break;
      }
      default: {
        candidate = generateBusinessNote(profile, row, rowIndex * 53 + attempt * 113);
        break;
      }
    }

    if (isNullValue(candidate) || isBannedFillValue(candidate)) continue;
    const key = String(candidate).trim().toLowerCase();
    if (mustBeUnique && usedValues.has(key)) continue;
    if (mustBeUnique) usedValues.add(key);
    return candidate;
  }

  // Last-resort guaranteed valid unique fallback (never banned)
  const fallbackUnique = `Record-${profile.tableName.slice(0, 4)}-${rowIndex + 1}-${crypto.randomUUID().slice(0, 6)}`;
  usedValues.add(fallbackUnique.toLowerCase());
  return clampTextLength(fallbackUnique, profile.maxLength);
}

// ─── 5. Strict Value & Constraint Validator (Rule 4 & Rule 7) ─────

export function validateCandidateCell(params: {
  value: unknown;
  profile: ColumnProfile;
  usedValues: Set<string>;
  validParentIds?: Set<string>;
  enforceUniqueness?: boolean;
}): { valid: boolean; reason?: string } {
  const { value, profile, usedValues, validParentIds, enforceUniqueness } = params;

  if (isNullValue(value) || isBannedFillValue(value)) {
    return { valid: false, reason: 'banned or null value' };
  }

  if (profile.maxLength && profile.maxLength > 0 && String(value).length > profile.maxLength) {
    return { valid: false, reason: 'exceeds max length' };
  }

  if (profile.inferredKind === 'number') {
    const parsed = parseNumberStrict(value);
    if (!parsed) return { valid: false, reason: 'invalid number type' };
    if (profile.minNum !== undefined && parsed.num < profile.minNum) {
      return { valid: false, reason: 'below min numeric bound' };
    }
    if (profile.maxNum !== undefined && parsed.num > profile.maxNum) {
      return { valid: false, reason: 'above max numeric bound' };
    }
    if (profile.allNonNegative && parsed.num < 0) {
      return { valid: false, reason: 'negative number not allowed' };
    }
  } else if (profile.inferredKind === 'date') {
    const parsed = parseFormattedDate(value, profile.dateOrder);
    if (!parsed) return { valid: false, reason: 'invalid date format' };
  } else if (profile.inferredKind === 'boolean') {
    if (typeof value !== 'boolean' && !/^(?:true|false|yes|no)$/i.test(String(value).trim())) {
      return { valid: false, reason: 'expected boolean' };
    }
  } else if (profile.inferredKind === 'email') {
    if (typeof value !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim())) {
      return { valid: false, reason: 'invalid email format' };
    }
  }

  if (profile.isForeignKey && validParentIds && validParentIds.size > 0) {
    if (!validParentIds.has(String(value))) {
      return { valid: false, reason: 'foreign key missing in parent table' };
    }
  }

  const checkUnique = enforceUniqueness ?? isUniqueRequiredForProfile(profile);
  if (checkUnique && usedValues.has(String(value).trim().toLowerCase())) {
    return { valid: false, reason: 'duplicate value' };
  }

  return { valid: true };
}

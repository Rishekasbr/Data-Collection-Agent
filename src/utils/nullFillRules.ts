import type {
  FillCellEntry,
  FillDomain,
  FillMethod,
  FillRuleMethod,
  WorkflowResultData,
  WorkflowResultPart,
} from '../types/utos';
import {
  DAY_MS,
  DEFAULT_ISO_DATE_SPEC,
  buildColumnProfile,
  detectIndianContext,
  formatUtcDateWithSpec,
  generateRealisticColumnValue,
  inferColumnDateOrder,
  isBannedFillValue,
  isNullValue,
  parseFormattedDate,
  parseNumberStrict,
  seededUnitFloat,
  serializeOriginalValue,
  validateCandidateCell,
  type ColumnProfile,
  type DateFormatSpec,
  type SchemaColumnMeta,
} from './fillGenerators';

export {
  BANNED_FILL_VALUES,
  isNullValue,
  isBannedFillValue,
  serializeOriginalValue,
} from './fillGenerators';

const UUID_RE = /^[\da-f]{8}-[\da-f]{4}-[1-8][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function mergeSchema(
  primary: Record<string, unknown> | null | undefined,
  override: Record<string, unknown> | null | undefined
): Record<string, unknown> {
  const base = primary && typeof primary === 'object' ? { ...primary } : {};
  if (!override || typeof override !== 'object') return base;
  if (!Array.isArray(base.entities) && !Array.isArray(base.tables)) {
    if (Array.isArray(override.entities)) base.entities = override.entities;
    else if (Array.isArray(override.tables)) base.tables = override.tables;
  }
  if (!Array.isArray(base.relationships) && Array.isArray(override.relationships)) {
    base.relationships = override.relationships;
  }
  return base;
}

interface ColumnDef {
  name: string;
  schemaType: string;
  maxLength?: number;
  nullable: boolean;
  unique: boolean;
  primary: boolean;
  foreign: boolean;
}

function findMatchingEntity(schema: Record<string, unknown>, entity: string): Record<string, unknown> | undefined {
  const entities = Array.isArray(schema.entities)
    ? schema.entities
    : Array.isArray(schema.tables)
    ? schema.tables
    : schema.entities && typeof schema.entities === 'object'
    ? Object.values(schema.entities)
    : [];
  return entities
    .map(asRecord)
    .filter((item): item is Record<string, unknown> => Boolean(item))
    .find(
      (item) =>
        String(item.name || item.entity || item.entity_name || item.table_name || '').toLowerCase() ===
        entity.toLowerCase()
    );
}

function buildColumnDefs(
  schema: Record<string, unknown>,
  entity: string,
  orderedCols: string[],
  rows: Record<string, unknown>[]
): ColumnDef[] {
  const entityInfo = findMatchingEntity(schema, entity);
  const definitions = Array.isArray(entityInfo?.columns) ? entityInfo.columns : [];
  const primaryKeys = Array.isArray(entityInfo?.primary_keys)
    ? entityInfo.primary_keys.map((k) => String(k).toLowerCase())
    : [];
  const defined = definitions.map(asRecord).filter((item): item is Record<string, unknown> => Boolean(item));
  const names = orderedCols.length
    ? orderedCols
    : defined.length
    ? defined.map((d) => String(d.name || d.column_name || d.field || '')).filter(Boolean)
    : [...new Set(rows.flatMap((row) => Object.keys(row)))];

  return names.map((name) => {
    const def = defined.find(
      (item) => String(item.name || item.column_name || item.field || '').toLowerCase() === name.toLowerCase()
    );
    const schemaType = String(def?.data_type || def?.type || '');
    const primary = Boolean(def?.is_primary_key || primaryKeys.includes(name.toLowerCase()));
    const foreign = Boolean(def?.is_foreign_key);
    const unique = Boolean(def?.unique || def?.is_unique || primary);
    const nullable = def?.nullable === undefined ? true : Boolean(def.nullable);
    const rawMaxLen = def?.max_length ?? def?.maxLength;
    const maxLength =
      typeof rawMaxLen === 'number' && Number.isFinite(rawMaxLen) && rawMaxLen > 0 ? rawMaxLen : undefined;
    return { name, schemaType, maxLength, nullable, unique, primary, foreign };
  });
}

interface ParsedDateValue {
  utcMs: number;
  spec: DateFormatSpec;
}

// ─── Structural Block Helper (Step 1) ─────────────────────────────

function findContiguousNullRuns(
  rows: Record<string, unknown>[],
  column: string,
  minBlockLen: number
): Array<{ start: number; end: number }> {
  const runs: Array<{ start: number; end: number }> = [];
  let runStart = -1;
  for (let r = 0; r <= rows.length; r++) {
    const emptyHere = r < rows.length && isNullValue(rows[r][column]);
    if (emptyHere && runStart < 0) {
      runStart = r;
    } else if (!emptyHere && runStart >= 0) {
      const runLen = r - runStart;
      const touchesBoundary = runStart === 0 || r === rows.length;
      if (runLen >= minBlockLen && (touchesBoundary || runLen >= Math.max(5, Math.ceil(rows.length * 0.2)))) {
        runs.push({ start: runStart, end: r });
      }
      runStart = -1;
    }
  }
  return runs;
}

function findStructuralNullRows(
  rows: Record<string, unknown>[],
  column: string,
  parts: WorkflowResultPart[] | undefined,
  allCols: string[]
): Set<number> {
  const out = new Set<number>();
  if (rows.length === 0) return out;

  const validParts = Array.isArray(parts)
    ? parts.filter((p) => p && typeof p.n === 'number' && p.n > 0 && Array.isArray(p.cols) && p.cols.length > 0)
    : [];
  if (validParts.length >= 2) {
    let offset = 0;
    for (const part of validParts) {
      const end = Math.min(rows.length, offset + part.n);
      const partCols = new Set(part.cols.map((c) => String(c).toLowerCase()));
      if (!partCols.has(column.toLowerCase())) {
        for (let r = offset; r < end; r++) {
          if (isNullValue(rows[r][column])) out.add(r);
        }
      }
      offset = end;
    }
    return out;
  }

  let nonNull = 0;
  for (let r = 0; r < rows.length; r++) {
    if (!isNullValue(rows[r][column])) nonNull += 1;
  }
  if (nonNull === 0 || nonNull === rows.length) return out;

  const minBlockLen = Math.max(3, Math.ceil(rows.length * 0.25));
  const myRuns = findContiguousNullRuns(rows, column, minBlockLen);
  if (myRuns.length === 0) return out;

  // Without explicit `parts` metadata, treat a contiguous null block as structural
  // only when another column shows a complementary source-dataset boundary.
  const otherBoundaries = new Set<number>();
  for (const otherCol of allCols) {
    if (otherCol === column) continue;
    for (const run of findContiguousNullRuns(rows, otherCol, minBlockLen)) {
      otherBoundaries.add(run.start);
      otherBoundaries.add(run.end);
    }
  }

  for (const run of myRuns) {
    const hasComplementaryBoundary =
      (run.start > 0 && otherBoundaries.has(run.start)) ||
      (run.end < rows.length && otherBoundaries.has(run.end));
    if (hasComplementaryBoundary) {
      for (let k = run.start; k < run.end; k++) out.add(k);
    }
  }
  return out;
}

// ─── Derived Formula Detection (>= 95% verified) (Step 3) ─────────

type DerivedEvaluator = (row: Record<string, unknown>) => number | undefined;

function detectVerifiedDerivedFormula(
  targetCol: string,
  numericCols: string[],
  rows: Record<string, unknown>[]
): DerivedEvaluator | null {
  const candidates = numericCols.filter((c) => c !== targetCol);
  if (candidates.length < 2) return null;

  const targetSampleIndices: number[] = [];
  for (let r = 0; r < rows.length && targetSampleIndices.length < 300; r++) {
    if (parseNumberStrict(rows[r][targetCol]) !== null) targetSampleIndices.push(r);
  }
  if (targetSampleIndices.length === 0) return null;

  const verify = (
    requiredCols: string[],
    compute: (vals: number[]) => number,
    nameHintScore: number
  ): { ok: boolean; precision: number; evalFn: DerivedEvaluator } | null => {
    let checked = 0;
    let matches = 0;
    let nonZeroMatches = 0;
    let maxDec = 0;

    for (const r of targetSampleIndices) {
      const row = rows[r];
      const tParsed = parseNumberStrict(row[targetCol]);
      if (!tParsed) continue;
      if (tParsed.decimals > maxDec) maxDec = tParsed.decimals;
      const args: number[] = [];
      let allPresent = true;
      for (const c of requiredCols) {
        const p = parseNumberStrict(row[c]);
        if (!p) {
          allPresent = false;
          break;
        }
        args.push(p.num);
      }
      if (!allPresent) continue;
      checked += 1;
      const pred = compute(args);
      const tol = Math.max(0.01, Math.abs(tParsed.num) * 0.005);
      if (Math.abs(pred - tParsed.num) <= tol) {
        matches += 1;
        if (Math.abs(tParsed.num) > 0) nonZeroMatches += 1;
      }
    }

    if (checked === 0) return null;
    if (matches / checked < 0.95) return null;
    // Prevent trivial 0 = 0 + 0 coincidences when no name hint supports it
    if (nonZeroMatches === 0 && nameHintScore === 0) return null;
    const dec = Math.min(4, maxDec);

    return {
      ok: true,
      precision: dec,
      evalFn: (row: Record<string, unknown>) => {
        const args: number[] = [];
        for (const c of requiredCols) {
          const p = parseNumberStrict(row[c]);
          if (!p) return undefined;
          args.push(p.num);
        }
        const val = compute(args);
        if (!Number.isFinite(val)) return undefined;
        return Number(val.toFixed(Math.max(dec, 2))).toString().includes('.') && dec === 0
          ? Math.round(val)
          : Number(val.toFixed(Math.min(4, Math.max(dec, 2))));
      },
    };
  };

  const lowerTarget = targetCol.toLowerCase();
  const isTotalLike = /total|amount|extended|line_total|subtotal|price|revenue|value/i.test(lowerTarget);
  const isDiffLike = /balance|remaining|net|margin|profit|variance|diff|due/i.test(lowerTarget);

  const qtyCol = candidates.find((c) => /^(?:qty|quantity|order_item_quantity|item_qty|units|count)$/i.test(c));
  const priceCol = candidates.find((c) => /^(?:unit_price|unit_cost|price_per_unit|price|rate|cost)$/i.test(c));
  const subtotalCol = candidates.find((c) => /^(?:subtotal|sub_total)$/i.test(c));
  const taxCol = candidates.find((c) => /^(?:tax|tax_amount|gst|gst_amount|vat)$/i.test(c));
  const discountCol = candidates.find((c) => /^(?:discount|discount_amount)$/i.test(c));

  // Try prioritized semantic formulas first
  if (qtyCol && priceCol) {
    const prod = verify([qtyCol, priceCol], ([a, b]) => a * b, isTotalLike ? 1 : 0);
    if (prod) return prod.evalFn;
    if (taxCol) {
      const prodTax = verify([qtyCol, priceCol, taxCol], ([a, b, c]) => a * b + c, isTotalLike ? 1 : 0);
      if (prodTax) return prodTax.evalFn;
    }
  }
  if (subtotalCol && taxCol && !discountCol) {
    const st = verify([subtotalCol, taxCol], ([a, b]) => a + b, isTotalLike ? 1 : 0);
    if (st) return st.evalFn;
  }
  if (subtotalCol && taxCol && discountCol) {
    const std = verify([subtotalCol, taxCol, discountCol], ([a, b, c]) => a + b - c, isTotalLike ? 1 : 0);
    if (std) return std.evalFn;
  }

  // Generic scan over pairs (capped at first 12 numeric columns so O(C^2) stays microseconds)
  const scanCols = candidates.slice(0, 12);
  for (let i = 0; i < scanCols.length; i++) {
    for (let j = i + 1; j < scanCols.length; j++) {
      const a = scanCols[i];
      const b = scanCols[j];
      const mul = verify([a, b], ([x, y]) => x * y, isTotalLike ? 1 : 0);
      if (mul) return mul.evalFn;
      const add = verify([a, b], ([x, y]) => x + y, isTotalLike ? 1 : 0);
      if (add) return add.evalFn;
      const sub1 = verify([a, b], ([x, y]) => x - y, isDiffLike ? 1 : 0);
      if (sub1) return sub1.evalFn;
      const sub2 = verify([b, a], ([x, y]) => x - y, isDiffLike ? 1 : 0);
      if (sub2) return sub2.evalFn;
    }
  }

  return null;
}

// ─── Relationship / Foreign Key Helpers (Step 2 & Step 4) ──────────

interface RelationshipLink {
  childCol: string;
  parentTable: string;
  parentCol: string;
}

function resolveRelationshipLinks(
  schema: Record<string, unknown>,
  entity: string,
  tables: WorkflowResultData['tables'],
  defsByEntity: Map<string, ColumnDef[]>
): RelationshipLink[] {
  const links: RelationshipLink[] = [];
  const relationships = Array.isArray(schema.relationships) ? schema.relationships : [];
  const flagFor = (ent: string, col: string) =>
    (defsByEntity.get(ent.toLowerCase()) || []).find((d) => d.name.toLowerCase() === col.toLowerCase());

  for (const rawRel of relationships) {
    const rel = asRecord(rawRel);
    if (!rel) continue;
    const srcEnt = String(rel.source_entity || '').toLowerCase();
    const tgtEnt = String(rel.target_entity || '').toLowerCase();
    const srcCol = String(rel.source_column || '');
    const tgtCol = String(rel.target_column || '');
    if (!srcEnt || !tgtEnt || !srcCol || !tgtCol) continue;

    const srcInfo = flagFor(srcEnt, srcCol);
    const tgtInfo = flagFor(tgtEnt, tgtCol);
    const relType = String(rel.type || '').toLowerCase();
    const sourceIsParent =
      (srcInfo?.primary && !tgtInfo?.primary) ||
      (tgtInfo?.foreign && !srcInfo?.foreign) ||
      relType === '1:n' ||
      relType === 'one_to_many';

    const child = sourceIsParent ? tgtEnt : srcEnt;
    const parent = sourceIsParent ? srcEnt : tgtEnt;
    const childCol = sourceIsParent ? tgtCol : srcCol;
    const parentCol = sourceIsParent ? srcCol : tgtCol;
    if (child !== entity.toLowerCase()) continue;

    const parentTableKey = Object.keys(tables).find((k) => k.toLowerCase() === parent);
    if (!parentTableKey) continue;
    links.push({ childCol, parentTable: parentTableKey, parentCol });
  }
  return links;
}

// ─── Patterned ID Sequence Generator (Step 2) ─────────────────────

const PATTERN_ID_RE = /^(.*?)(\d+)$/;

function nextUniqueSequenceId(neighborStr: string, column: string, used: Set<string>): string | number {
  const trimmed = neighborStr.trim();
  if (/^\d+$/.test(trimmed)) {
    const isZeroPadded = trimmed.length > 1 && trimmed.startsWith('0');
    let nextNum = Number(trimmed) + 1;
    let cand = isZeroPadded ? String(nextNum).padStart(trimmed.length, '0') : String(nextNum);
    while (used.has(cand.toLowerCase())) {
      nextNum += 1;
      cand = isZeroPadded ? String(nextNum).padStart(trimmed.length, '0') : String(nextNum);
    }
    used.add(cand.toLowerCase());
    return isZeroPadded ? cand : nextNum;
  }

  if (UUID_RE.test(trimmed)) {
    let cand = crypto.randomUUID();
    while (used.has(cand.toLowerCase())) cand = crypto.randomUUID();
    used.add(cand.toLowerCase());
    return cand;
  }

  const m = trimmed.match(PATTERN_ID_RE);
  if (m) {
    const prefix = m[1];
    const width = m[2].length;
    let nextNum = Number(m[2]) + 1;
    let cand = `${prefix}${String(nextNum).padStart(width, '0')}`;
    while (used.has(cand.toLowerCase())) {
      nextNum += 1;
      cand = `${prefix}${String(nextNum).padStart(width, '0')}`;
    }
    used.add(cand.toLowerCase());
    return cand;
  }

  let seq = used.size + 1;
  let cand = `${column.replace(/[^A-Za-z0-9]/g, '').slice(0, 6).toUpperCase() || 'REC'}-${String(seq).padStart(4, '0')}`;
  while (used.has(cand.toLowerCase())) {
    seq += 1;
    cand = `${column.replace(/[^A-Za-z0-9]/g, '').slice(0, 6).toUpperCase() || 'REC'}-${String(seq).padStart(4, '0')}`;
  }
  used.add(cand.toLowerCase());
  return cand;
}

function pickNeighborRows(
  rows: Record<string, unknown>[],
  allCols: string[],
  maxRows = 8
): Record<string, unknown>[] {
  if (rows.length === 0) return [];
  const step = Math.max(1, Math.floor(rows.length / maxRows));
  const picked: Record<string, unknown>[] = [];
  const keepCols = allCols.slice(0, 10);
  for (let r = 0; r < rows.length && picked.length < maxRows; r += step) {
    const compact: Record<string, unknown> = {};
    for (const c of keepCols) {
      const v = rows[r]?.[c];
      if (!isNullValue(v) && !isBannedFillValue(v)) {
        compact[c] = v;
      }
    }
    if (Object.keys(compact).length > 0) {
      picked.push(compact);
    }
  }
  return picked;
}

// ─── Pending Step-8 Word-Based & Empty Column Descriptor ──────────

export interface PendingLlmColumnTask {
  entity: string;
  column: string;
  rowIndices: number[];
  contextCols: string[];
  samples: string[];
  profile: ColumnProfile;
  neighborRows: Record<string, unknown>[];
  isEmptyColumn?: boolean;
}

export interface LocalRulesRunOutput {
  tables: WorkflowResultData['tables'];
  columnsByEntity: Record<string, string[]>;
  fillEntries: FillCellEntry[];
  filledCellMethods: Record<string, FillMethod>;
  filledCellReasons: Record<string, string>;
  domains: Record<string, FillDomain>;
  pendingLlmTasks: PendingLlmColumnTask[];
  completedEntities: string[];
  columnProfiles: Record<string, ColumnProfile>;
  usedValuesByCol: Record<string, string[]>;
  validParentIdsByCol: Record<string, unknown[]>;
  nullsBefore: number;
  totalRowsProcessed: number;
  rulesDurationMs: number;
}

export function runLocalRulesOnDataset(
  data: WorkflowResultData,
  schemaOverride?: Record<string, unknown> | null
): LocalRulesRunOutput {
  const startedMs = performance.now();
  const schema = mergeSchema(data.schema, schemaOverride);
  const entityNames = Object.keys(data.tables).filter((name) => name !== '_meta');

  const workingTables: WorkflowResultData['tables'] = Object.fromEntries(
    entityNames.map((entity) => [entity, (data.tables[entity] || []).map((row) => ({ ...row }))])
  );

  const columnsByEntity: Record<string, string[]> = {};
  const defsByEntity = new Map<string, ColumnDef[]>();
  const indianContextByEntity = new Map<string, boolean>();
  const tableDateSpecByEntity = new Map<string, DateFormatSpec>();
  const domains: Record<string, FillDomain> = {};
  let nullsBefore = 0;
  let totalRowsProcessed = 0;

  for (const entity of entityNames) {
    const rows = workingTables[entity];
    totalRowsProcessed += rows.length;
    const orderedCols = data.columns[entity]?.length
      ? data.columns[entity]
      : [...new Set(rows.flatMap((r) => Object.keys(r)))];
    columnsByEntity[entity] = orderedCols;
    const defs = buildColumnDefs(schema, entity, orderedCols, rows);
    defsByEntity.set(entity.toLowerCase(), defs);
    indianContextByEntity.set(entity, detectIndianContext(rows));

    // Infer table's primary date format so empty date columns inherit exact table conventions
    let inferredTableDateSpec: DateFormatSpec | undefined;
    for (const col of orderedCols) {
      const sampleStrs: string[] = [];
      for (let r = 0; r < rows.length && sampleStrs.length < 25; r++) {
        const val = rows[r]?.[col];
        if (!isNullValue(val) && typeof val === 'string') sampleStrs.push(val);
      }
      if (sampleStrs.length > 0) {
        const order = inferColumnDateOrder(sampleStrs);
        for (const s of sampleStrs) {
          const parsed = parseFormattedDate(s, order);
          if (parsed) {
            inferredTableDateSpec = parsed.spec;
            break;
          }
        }
      }
      if (inferredTableDateSpec) break;
    }
    tableDateSpecByEntity.set(entity, inferredTableDateSpec || DEFAULT_ISO_DATE_SPEC);

    const hay = `${entity} ${orderedCols.join(' ')}`.toLowerCase();
    domains[entity] = /invoice|payment|order|supplier|tax|amount/.test(hay)
      ? 'procurement/finance'
      : /patient|medical|diagnosis|health/.test(hay)
      ? 'medical/health'
      : 'general';

    for (let r = 0; r < rows.length; r++) {
      const row = rows[r];
      for (let c = 0; c < orderedCols.length; c++) {
        if (isNullValue(row[orderedCols[c]])) nullsBefore += 1;
      }
    }
  }

  const fillEntries: FillCellEntry[] = [];
  const filledCellMethods: Record<string, FillMethod> = {};
  const filledCellReasons: Record<string, string> = {};
  const filledCellSet = new Set<string>();
  const usedSets = new Map<string, Set<string>>();

  const getUsedSet = (entity: string, col: string): Set<string> => {
    const key = `${entity}|${col}`;
    let set = usedSets.get(key);
    if (!set) {
      set = new Set<string>();
      const rows = workingTables[entity] || [];
      for (let r = 0; r < rows.length; r++) {
        const v = rows[r]?.[col];
        if (!isNullValue(v) && !isBannedFillValue(v)) {
          set.add(String(v).trim().toLowerCase());
        }
      }
      usedSets.set(key, set);
    }
    return set;
  };

  const recordCellFill = (
    entity: string,
    rowIndex: number,
    column: string,
    originalVal: unknown,
    newVal: unknown,
    method: FillRuleMethod
  ) => {
    const cellKey = `${entity}|${rowIndex}|${column}`;
    if (filledCellSet.has(cellKey)) return;
    if (isNullValue(newVal) || isBannedFillValue(newVal)) return;
    const rows = workingTables[entity];
    if (!isNullValue(rows[rowIndex][column])) return;

    filledCellSet.add(cellKey);
    rows[rowIndex][column] = newVal;
    getUsedSet(entity, column).add(String(newVal).trim().toLowerCase());

    const methodCategory: FillMethod = method === 'LLM' ? 'LLM' : method === 'fallback' ? 'fallback' : 'rule';
    filledCellMethods[cellKey] = methodCategory;
    filledCellReasons[cellKey] = method;
    fillEntries.push({
      table: entity,
      row: rowIndex + 1,
      column,
      originalValue: serializeOriginalValue(originalVal),
      newValue: newVal,
      methodCategory,
      method,
    });
  };

  // Pre-build relationship links per entity & pre-fill Primary Keys globally first so FKs always see valid PKs
  const linksByEntity = new Map<string, RelationshipLink[]>();
  const fkColsByEntity = new Map<string, Map<string, RelationshipLink>>();
  for (const entity of entityNames) {
    const links = resolveRelationshipLinks(schema, entity, workingTables, defsByEntity);
    linksByEntity.set(entity, links);
    const fkMap = new Map<string, RelationshipLink>();
    for (const link of links) {
      fkMap.set(link.childCol.toLowerCase(), link);
    }
    fkColsByEntity.set(entity, fkMap);
  }

  // Pass A: Primary Key sequences across all tables (including 100%-empty PK columns) so parent PKs are complete
  for (const entity of entityNames) {
    const rows = workingTables[entity];
    const cols = columnsByEntity[entity];
    const defs = defsByEntity.get(entity.toLowerCase()) || [];
    const fkMap = fkColsByEntity.get(entity) || new Map<string, RelationshipLink>();

    for (const col of cols) {
      if (rows.length === 0) break;
      const def = defs.find((d) => d.name === col);
      let nonNullCount = 0;
      const nonNullSamples: unknown[] = [];
      const distinctValues = new Set<string>();

      for (let r = 0; r < rows.length; r++) {
        const v = rows[r][col];
        if (!isNullValue(v)) {
          nonNullCount += 1;
          distinctValues.add(String(v));
          if (nonNullSamples.length < 30) nonNullSamples.push(v);
        }
      }

      const isFk = Boolean(def?.foreign || fkMap.has(col.toLowerCase()));
      const isNamedId = /^(?:id|.*_id|code|.*_code|.*_no|.*_number|number)$/i.test(col);
      const allPatternIds =
        nonNullSamples.length > 0 &&
        nonNullSamples.every((v) => /^[A-Za-z]{1,8}[-_]?\d{2,}$/.test(String(v).trim()));
      const allIntegerIds =
        (Boolean(def?.primary) || col.toLowerCase() === 'id') &&
        nonNullSamples.every((v) => /^\d+$/.test(String(v).trim()));
      const looksUniqueId = nonNullCount > 0 && distinctValues.size >= Math.ceil(nonNullCount * 0.85);

      const isPkSequence =
        !isFk &&
        (Boolean(def?.primary) || col.toLowerCase() === 'id' || (isNamedId && looksUniqueId) || (allPatternIds && looksUniqueId) || allIntegerIds);

      if (isPkSequence && nonNullCount < rows.length) {
        const usedSet = getUsedSet(entity, col);
        let firstNonNullStr = '';
        for (let r = 0; r < rows.length; r++) {
          if (!isNullValue(rows[r][col])) {
            firstNonNullStr = String(rows[r][col]);
            break;
          }
        }
        const defaultPrefixSeed = `${entity.replace(/[^A-Za-z]/g, '').slice(0, 3).toUpperCase() || 'ID'}0000`;

        let lastNeighborStr = '';
        for (let r = 0; r < rows.length; r++) {
          const cur = rows[r][col];
          if (!isNullValue(cur)) {
            lastNeighborStr = String(cur);
            continue;
          }
          if (filledCellSet.has(`${entity}|${r}|${col}`)) continue;
          const seedStr = lastNeighborStr || firstNonNullStr || defaultPrefixSeed;
          const generated = nextUniqueSequenceId(seedStr, col, usedSet);
          lastNeighborStr = String(generated);
          recordCellFill(entity, r, col, cur, generated, 'sequence');
        }
      }
    }
  }

  // Build cached valid parent IDs + full ColumnProfiles across all tables
  const validParentSetMap = new Map<string, Set<string>>();
  const validParentValuesMap = new Map<string, unknown[]>();
  const validParentIdsByCol: Record<string, unknown[]> = {};
  const columnProfiles: Record<string, ColumnProfile> = {};

  for (const entity of entityNames) {
    const rows = workingTables[entity];
    const cols = columnsByEntity[entity];
    const defs = defsByEntity.get(entity.toLowerCase()) || [];
    const fkMap = fkColsByEntity.get(entity) || new Map<string, RelationshipLink>();
    const tableDateSpec = tableDateSpecByEntity.get(entity) || DEFAULT_ISO_DATE_SPEC;
    const indianContext = indianContextByEntity.get(entity) ?? false;

    for (const col of cols) {
      const key = `${entity}|${col}`;
      const def = defs.find((d) => d.name === col);
      const link = fkMap.get(col.toLowerCase());

      let validParentSet: Set<string> | undefined;
      let validParentValues: unknown[] = [];
      let fkTarget: SchemaColumnMeta['fkTarget'] | undefined;

      if (link) {
        const parentRows = workingTables[link.parentTable] || [];
        const actualParentCol =
          parentRows[0] &&
          Object.keys(parentRows[0]).find((c) => c.toLowerCase() === link.parentCol.toLowerCase());
        const pCol = actualParentCol || link.parentCol;
        validParentSet = new Set<string>();
        for (let pr = 0; pr < parentRows.length; pr++) {
          const pv = parentRows[pr][pCol];
          if (!isNullValue(pv) && !isBannedFillValue(pv)) {
            validParentSet.add(String(pv));
            validParentValues.push(pv);
          }
        }
        validParentSetMap.set(key, validParentSet);
        validParentValuesMap.set(key, validParentValues);
        validParentIdsByCol[key] = validParentValues.slice(0, 200);
        fkTarget = {
          parentTable: link.parentTable,
          parentColumn: pCol,
          validIdsCount: validParentValues.length,
        };
      }

      const schemaMeta: SchemaColumnMeta = {
        name: col,
        declaredType: def?.schemaType || '',
        maxLength: def?.maxLength,
        nullable: def?.nullable ?? true,
        unique: def?.unique ?? false,
        primary: def?.primary ?? false,
        foreign: Boolean(def?.foreign || link),
        fkTarget,
      };

      const profile = buildColumnProfile({
        tableName: entity,
        columnName: col,
        schemaMeta,
        allColumns: cols,
        rows,
        tableDateSpec,
        indianContext,
      });
      columnProfiles[key] = profile;
      getUsedSet(entity, col);
    }
  }

  // Pass B: Foreign Keys + Empty/Structural Columns + Derived + Lookup + Dates + Numbers + Domain Rotation + Step-8 Queue
  const pendingLlmTasks: PendingLlmColumnTask[] = [];
  const completedEntities: string[] = [];

  for (const entity of entityNames) {
    const rows = workingTables[entity];
    const cols = columnsByEntity[entity];
    const defs = defsByEntity.get(entity.toLowerCase()) || [];
    const fkMap = fkColsByEntity.get(entity) || new Map<string, RelationshipLink>();
    const parts = data.parts?.[entity];
    const neighborRows = pickNeighborRows(rows, cols, 8);
    const entityLlmCols: PendingLlmColumnTask[] = [];

    // 1. Foreign Keys (Step 2b) - works for both partial nulls and 100%-empty FK columns
    for (const [lowerCol] of fkMap.entries()) {
      const col = cols.find((c) => c.toLowerCase() === lowerCol);
      if (!col) continue;
      const key = `${entity}|${col}`;
      const validParentSet = validParentSetMap.get(key);
      const validParentValues = validParentValuesMap.get(key) || [];
      if (!validParentSet || validParentValues.length === 0) continue;

      const fkFreq = new Map<string, { val: unknown; count: number }>();
      for (let r = 0; r < rows.length; r++) {
        const v = rows[r][col];
        if (!isNullValue(v) && !isBannedFillValue(v) && validParentSet.has(String(v))) {
          const k = String(v);
          fkFreq.set(k, { val: v, count: (fkFreq.get(k)?.count || 0) + 1 });
        }
      }
      const fkDomain = fkFreq.size > 0
        ? [...fkFreq.values()].sort((a, b) => b.count - a.count).map((x) => x.val)
        : validParentValues;

      let rotIdx = 0;
      let nearestValidAbove: unknown = undefined;
      for (let r = 0; r < rows.length; r++) {
        const v = rows[r][col];
        if (!isNullValue(v) && !isBannedFillValue(v) && validParentSet.has(String(v))) {
          nearestValidAbove = v;
          continue;
        }
        if (filledCellSet.has(`${entity}|${r}|${col}`) || !isNullValue(v)) continue;
        const chosen = nearestValidAbove !== undefined && fkFreq.size > 0 && rows.length <= 20
          ? nearestValidAbove
          : fkDomain[rotIdx++ % fkDomain.length];
        recordCellFill(entity, r, col, v, chosen, 'foreign key');
      }
    }

    // 2. Empty columns (100% empty non-PK, non-FK) -> route to LLM (Step 8) with profile + context (NO 'Not Available'!)
    const emptyColumnSet = new Set<string>();
    for (const col of cols) {
      if (rows.length === 0) break;
      const key = `${entity}|${col}`;
      const profile = columnProfiles[key];
      let hasAnyVal = false;
      for (let r = 0; r < rows.length; r++) {
        if (!isNullValue(rows[r][col])) {
          hasAnyVal = true;
          break;
        }
      }
      if (!hasAnyVal) {
        emptyColumnSet.add(col);
        const contextCols = cols
          .filter((c) => c !== col)
          .filter((c) => !emptyColumnSet.has(c))
          .slice(0, 4);
        entityLlmCols.push({
          entity,
          column: col,
          rowIndices: Array.from({ length: rows.length }, (_, idx) => idx),
          contextCols,
          samples: profile.distinctSamples,
          profile,
          neighborRows,
          isEmptyColumn: true,
        });
      }
    }

    // 3. Structural empty blocks (partially null columns across merged sources) -> realistic contextual generation (NO 'N/A'!)
    for (const col of cols) {
      if (emptyColumnSet.has(col) || rows.length === 0) continue;
      const key = `${entity}|${col}`;
      const profile = columnProfiles[key];
      const usedSet = getUsedSet(entity, col);
      const validParentValues = validParentValuesMap.get(key);
      const structuralRows = findStructuralNullRows(rows, col, parts, cols);
      if (structuralRows.size > 0) {
        for (const r of structuralRows) {
          if (filledCellSet.has(`${entity}|${r}|${col}`) || !isNullValue(rows[r][col])) continue;
          const generated = generateRealisticColumnValue(profile, rows[r], r, usedSet, validParentValues);
          recordCellFill(entity, r, col, rows[r][col], generated, 'structural');
        }
      }
    }

    // 4. Scan numeric columns once for Derived Formulas (Step 3)
    const numericCols: string[] = [];
    for (const col of cols) {
      let nonNull = 0;
      let numericCount = 0;
      for (let r = 0; r < rows.length && nonNull < 50; r++) {
        const v = rows[r][col];
        if (!isNullValue(v) && !filledCellSet.has(`${entity}|${r}|${col}`)) {
          nonNull += 1;
          if (parseNumberStrict(v) !== null) numericCount += 1;
        }
      }
      if (nonNull > 0 && numericCount / nonNull >= 0.9) {
        numericCols.push(col);
      }
    }

    for (const col of numericCols) {
      const hasNulls = rows.some((row, r) => !filledCellSet.has(`${entity}|${r}|${col}`) && isNullValue(row[col]));
      if (!hasNulls) continue;
      const formula = detectVerifiedDerivedFormula(col, numericCols, rows);
      if (!formula) continue;
      const key = `${entity}|${col}`;
      const profile = columnProfiles[key];
      const usedSet = getUsedSet(entity, col);
      for (let r = 0; r < rows.length; r++) {
        if (filledCellSet.has(`${entity}|${r}|${col}`) || !isNullValue(rows[r][col])) continue;
        const computed = formula(rows[r]);
        if (computed !== undefined && !isNullValue(computed) && !isBannedFillValue(computed)) {
          const check = validateCandidateCell({ value: computed, profile, usedValues: usedSet, enforceUniqueness: false });
          if (check.valid) {
            recordCellFill(entity, r, col, rows[r][col], computed, 'derived');
          }
        }
      }
    }

    // 5. Remaining columns -> Lookup (Step 4), Dates (Step 5), Numbers (Step 6), Categories/Modes (Step 7), or Step 8
    const idAndKeyCols = cols.filter((c) => {
      const def = defs.find((d) => d.name === c);
      return Boolean(def?.primary || def?.foreign || /^(?:id|.*_id|.*_code|code|sku)$/i.test(c));
    });

    for (const col of cols) {
      if (emptyColumnSet.has(col)) continue;

      const remainingNullIndices: number[] = [];
      for (let r = 0; r < rows.length; r++) {
        if (!filledCellSet.has(`${entity}|${r}|${col}`) && isNullValue(rows[r][col])) {
          remainingNullIndices.push(r);
        }
      }
      if (remainingNullIndices.length === 0) continue;

      const key = `${entity}|${col}`;
      const profile = columnProfiles[key];
      const usedSet = getUsedSet(entity, col);
      const validParentSet = validParentSetMap.get(key);

      // Step 4: Lookup by another column (e.g. customer_id -> customer_name)
      const lookupKeys = idAndKeyCols.filter((k) => k !== col);
      for (const keyCol of lookupKeys) {
        const pairMap = new Map<string, { val: unknown; conflict: boolean }>();
        for (let r = 0; r < rows.length; r++) {
          const kv = rows[r][keyCol];
          const tv = rows[r][col];
          if (isNullValue(kv) || isNullValue(tv) || isBannedFillValue(tv) || filledCellSet.has(`${entity}|${r}|${col}`)) continue;
          const kStr = String(kv);
          const existing = pairMap.get(kStr);
          if (!existing) {
            pairMap.set(kStr, { val: tv, conflict: false });
          } else if (String(existing.val) !== String(tv)) {
            existing.conflict = true;
          }
        }
        const rel = fkMap.get(keyCol.toLowerCase());
        if (rel) {
          const parentRows = workingTables[rel.parentTable] || [];
          if (parentRows.length > 0) {
            const pKeys = Object.keys(parentRows[0]);
            const actualParentKey = pKeys.find((c) => c.toLowerCase() === rel.parentCol.toLowerCase());
            const actualParentTarget =
              pKeys.find((c) => c.toLowerCase() === col.toLowerCase()) ||
              pKeys.find((c) => `${rel.parentTable.toLowerCase()}_${c.toLowerCase()}` === col.toLowerCase());
            if (actualParentKey && actualParentTarget) {
              for (let pr = 0; pr < parentRows.length; pr++) {
                const pkv = parentRows[pr][actualParentKey];
                const ptv = parentRows[pr][actualParentTarget];
                if (!isNullValue(pkv) && !isNullValue(ptv) && !isBannedFillValue(ptv) && !pairMap.has(String(pkv))) {
                  pairMap.set(String(pkv), { val: ptv, conflict: false });
                }
              }
            }
          }
        }

        if (pairMap.size > 0) {
          for (const r of remainingNullIndices) {
            if (filledCellSet.has(`${entity}|${r}|${col}`) || !isNullValue(rows[r][col])) continue;
            const kv = rows[r][keyCol];
            if (isNullValue(kv)) continue;
            const hit = pairMap.get(String(kv));
            if (hit && !hit.conflict && !isBannedFillValue(hit.val)) {
              const check = validateCandidateCell({
                value: hit.val,
                profile,
                usedValues: usedSet,
                validParentIds: validParentSet,
                enforceUniqueness: false,
              });
              if (check.valid) {
                recordCellFill(entity, r, col, rows[r][col], hit.val, 'lookup');
              }
            }
          }
        }
      }

      // Check remaining nulls after lookup
      const afterLookupNulls: number[] = [];
      for (let r = 0; r < rows.length; r++) {
        if (!filledCellSet.has(`${entity}|${r}|${col}`) && isNullValue(rows[r][col])) {
          afterLookupNulls.push(r);
        }
      }
      if (afterLookupNulls.length === 0) continue;

      // Classify remaining column values cleanly in ONE scan
      const nonNullSamplesRaw: unknown[] = [];
      const stringSamplesForDateOrder: string[] = [];
      const valueFreq = new Map<string, { val: unknown; count: number }>();
      let booleanCount = 0;
      let numberCount = 0;
      let zeroCount = 0;
      let allNonNegative = true;
      let maxDecimals = 0;
      let minNum = Infinity;
      let maxNum = -Infinity;

      for (let r = 0; r < rows.length; r++) {
        const val = rows[r][col];
        if (isNullValue(val) || isBannedFillValue(val) || filledCellSet.has(`${entity}|${r}|${col}`)) continue;
        nonNullSamplesRaw.push(val);
        const s = String(val);
        if (stringSamplesForDateOrder.length < 30 && typeof val === 'string') {
          stringSamplesForDateOrder.push(val);
        }
        const prev = valueFreq.get(s);
        valueFreq.set(s, { val, count: (prev?.count || 0) + 1 });

        if (typeof val === 'boolean' || /^(?:true|false|yes|no)$/i.test(s.trim())) {
          booleanCount += 1;
        }
        const np = parseNumberStrict(val);
        if (np !== null) {
          numberCount += 1;
          if (np.num === 0) zeroCount += 1;
          if (np.num < 0) allNonNegative = false;
          if (np.decimals > maxDecimals) maxDecimals = np.decimals;
          if (np.num < minNum) minNum = np.num;
          if (np.num > maxNum) maxNum = np.num;
        }
      }

      const nonNullTotal = nonNullSamplesRaw.length;
      const dateOrder = inferColumnDateOrder(stringSamplesForDateOrder);
      let dateCount = 0;
      const checkDateCap = Math.min(nonNullTotal, 40);
      for (let i = 0; i < checkDateCap; i++) {
        if (parseFormattedDate(nonNullSamplesRaw[i], dateOrder) !== null) dateCount += 1;
      }

      const def = defs.find((d) => d.name === col);
      const schemaLower = (def?.schemaType || '').toLowerCase();

      // Step 5: Dates / datetimes / days (unique non-repeating valid dates in exact column format)
      const isDateCol =
        /date|time/.test(schemaLower) ||
        (checkDateCap > 0 && dateCount / checkDateCap >= 0.85);

      if (isDateCol && nonNullTotal > 0) {
        const parsedRowDates = new Array<ParsedDateValue | null>(rows.length).fill(null);
        for (let r = 0; r < rows.length; r++) {
          const val = rows[r][col];
          if (!isNullValue(val) && !filledCellSet.has(`${entity}|${r}|${col}`)) {
            parsedRowDates[r] = parseFormattedDate(val, dateOrder);
          }
        }

        const nextValidDateBelow = new Array<{ idx: number; parsed: ParsedDateValue } | null>(rows.length).fill(null);
        let nextKnown: { idx: number; parsed: ParsedDateValue } | null = null;
        for (let r = rows.length - 1; r >= 0; r--) {
          nextValidDateBelow[r] = nextKnown;
          if (parsedRowDates[r]) nextKnown = { idx: r, parsed: parsedRowDates[r]! };
        }

        const allKnown: Array<{ idx: number; parsed: ParsedDateValue }> = [];
        for (let r = 0; r < rows.length && allKnown.length < 10; r++) {
          if (parsedRowDates[r]) allKnown.push({ idx: r, parsed: parsedRowDates[r]! });
        }

        const medianStepOf = (window: Array<{ idx: number; parsed: ParsedDateValue }>): number => {
          if (window.length < 2) return DAY_MS;
          const steps: number[] = [];
          for (let i = 1; i < window.length; i++) {
            const gap = Math.max(1, window[i].idx - window[i - 1].idx);
            steps.push((window[i].parsed.utcMs - window[i - 1].parsed.utcMs) / gap);
          }
          steps.sort((a, b) => a - b);
          const mid = Math.floor(steps.length / 2);
          return steps.length % 2 ? steps[mid] : (steps[mid - 1] + steps[mid]) / 2;
        };

        const globalDefaultStep = medianStepOf(allKnown);
        const recentAbove: Array<{ idx: number; parsed: ParsedDateValue }> = [];

        const ensureUniqueDateFormatted = (baseMs: number, spec: DateFormatSpec): { utcMs: number; formatted: string } => {
          const minSafeMs = Date.UTC(1975, 0, 1);
          const maxSafeMs = /expiry|due|end|closing/i.test(col) ? Date.UTC(2032, 11, 31) : Date.now();
          let candidateMs = baseMs;
          if (candidateMs < minSafeMs) candidateMs = Date.UTC(2020, 0, 1);
          if (candidateMs > maxSafeMs) candidateMs = maxSafeMs - DAY_MS;

          for (let bump = 0; bump < 5000; bump++) {
            const testMs = bump === 0 ? candidateMs : candidateMs + bump * DAY_MS;
            const boundedMs = testMs > maxSafeMs ? candidateMs - bump * DAY_MS : testMs;
            const formatted = formatUtcDateWithSpec(boundedMs, spec);
            if (!isBannedFillValue(formatted) && !usedSet.has(formatted.trim().toLowerCase())) {
              return { utcMs: boundedMs, formatted };
            }
          }
          const gen = generateRealisticColumnValue(profile, rows[0] || {}, usedSet.size + 1, usedSet);
          return { utcMs: candidateMs, formatted: String(gen) };
        };

        for (let r = 0; r < rows.length; r++) {
          const existing = parsedRowDates[r];
          if (existing) {
            recentAbove.push({ idx: r, parsed: existing });
            if (recentAbove.length > 5) recentAbove.shift();
            continue;
          }
          if (filledCellSet.has(`${entity}|${r}|${col}`) || !isNullValue(rows[r][col])) continue;

          if (recentAbove.length > 0) {
            const step = recentAbove.length >= 2 ? medianStepOf(recentAbove) : globalDefaultStep;
            const prev = recentAbove[recentAbove.length - 1];
            const rawTargetMs = prev.parsed.utcMs + step * (r - prev.idx);
            const { utcMs, formatted } = ensureUniqueDateFormatted(rawTargetMs, prev.parsed.spec);
            const filledParsed: ParsedDateValue = { utcMs, spec: prev.parsed.spec };
            recentAbove.push({ idx: r, parsed: filledParsed });
            if (recentAbove.length > 5) recentAbove.shift();
            recordCellFill(entity, r, col, rows[r][col], formatted, 'date step');
          } else if (nextValidDateBelow[r]) {
            const below = nextValidDateBelow[r]!;
            const rawTargetMs = below.parsed.utcMs - globalDefaultStep * (below.idx - r);
            const { utcMs, formatted } = ensureUniqueDateFormatted(rawTargetMs, below.parsed.spec);
            const filledParsed: ParsedDateValue = { utcMs, spec: below.parsed.spec };
            recentAbove.push({ idx: r, parsed: filledParsed });
            if (recentAbove.length > 5) recentAbove.shift();
            recordCellFill(entity, r, col, rows[r][col], formatted, 'date step');
          }
        }
        continue;
      }

      // Step 6: Numbers (O(1) per row using sliding window of 5 nearest non-null neighbors)
      const isNumericCol =
        /int|float|double|decimal|numeric|number|real|money|currency/.test(schemaLower) ||
        (nonNullTotal > 0 && numberCount / nonNullTotal >= 0.9);

      if (isNumericCol && numberCount > 0) {
        const parsedNums = new Array<number | null>(rows.length).fill(null);
        const isStringNum = typeof nonNullSamplesRaw[0] === 'string';
        for (let r = 0; r < rows.length; r++) {
          const val = rows[r][col];
          if (!isNullValue(val) && !filledCellSet.has(`${entity}|${r}|${col}`)) {
            const p = parseNumberStrict(val);
            if (p) parsedNums[r] = p.num;
          }
        }

        const firstFiveBelow: number[] = [];
        for (let r = 0; r < rows.length && firstFiveBelow.length < 5; r++) {
          if (parsedNums[r] !== null) firstFiveBelow.push(parsedNums[r]!);
        }

        const zeroRatio = zeroCount / numberCount;
        const recentNeighbors: number[] = [];

        for (let r = 0; r < rows.length; r++) {
          const pn = parsedNums[r];
          if (pn !== null) {
            recentNeighbors.push(pn);
            if (recentNeighbors.length > 5) recentNeighbors.shift();
            continue;
          }
          if (filledCellSet.has(`${entity}|${r}|${col}`) || !isNullValue(rows[r][col])) continue;

          const window = recentNeighbors.length > 0 ? recentNeighbors : firstFiveBelow;
          let lo = window[0];
          let hi = window[0];
          for (let i = 1; i < window.length; i++) {
            if (window[i] < lo) lo = window[i];
            if (window[i] > hi) hi = window[i];
          }
          if (allNonNegative && lo < 0) lo = 0;

          let chosen: number;
          if (window.every((v) => v === 0)) {
            chosen = 0;
          } else {
            const u = seededUnitFloat(`${entity}|${col}|${r}`);
            if (zeroRatio >= 0.6 && u < zeroRatio) {
              chosen = 0;
            } else if (maxDecimals === 0) {
              const span = Math.floor(hi) - Math.ceil(lo) + 1;
              chosen = span > 1 ? Math.ceil(lo) + Math.floor(u * span) : Math.round(lo);
              if (chosen > hi) chosen = Math.floor(hi);
              if (chosen < lo) chosen = Math.ceil(lo);
            } else {
              const rawVal = lo + u * (hi - lo);
              chosen = Number(rawVal.toFixed(maxDecimals));
              if (chosen < lo) chosen = lo;
              if (chosen > hi) chosen = hi;
            }
          }

          if (allNonNegative && chosen < 0) chosen = 0;
          const outputVal = isStringNum ? chosen.toFixed(maxDecimals) : chosen;
          recentNeighbors.push(chosen);
          if (recentNeighbors.length > 5) recentNeighbors.shift();
          recordCellFill(entity, r, col, rows[r][col], outputVal, 'neighbor range');
        }
        continue;
      }

      // Step 7: Categories, booleans, statuses, currencies, countries, or low-cardinality text
      // Rotate/distribute across ALL valid non-banned domain values rather than repeating one mode
      const sortedCounts = [...valueFreq.values()].sort((a, b) => b.count - a.count);
      const validDomain = sortedCounts
        .map((entry) => entry.val)
        .filter((v) => !isNullValue(v) && !isBannedFillValue(v));

      const top5Sum = sortedCounts.slice(0, 5).reduce((sum, item) => sum + item.count, 0);
      const top5Coverage = nonNullTotal > 0 ? top5Sum / nonNullTotal : 0;
      const isBooleanCol =
        /bool/.test(schemaLower) || (nonNullTotal > 0 && booleanCount / nonNullTotal >= 0.9);
      const isCategoryHint =
        /^(?:status|state|category|type|currency|country|region|tier|priority|method|unit|flag|gender|grade|channel)$/i.test(
          col
        ) || /(?:_status|_state|_type|_category|_currency|_country)$/i.test(col);
      const isLowCardinality =
        nonNullTotal > 0 && (valueFreq.size <= 30 || top5Coverage >= 0.8);

      if ((isBooleanCol || isCategoryHint || isLowCardinality) && (validDomain.length > 0 || isBooleanCol)) {
        const domainPool =
          validDomain.length > 0
            ? validDomain
            : [true, false];

        let rotIdx = 0;
        for (let r = 0; r < rows.length; r++) {
          const cur = rows[r][col];
          if (filledCellSet.has(`${entity}|${r}|${col}`) || !isNullValue(cur)) continue;
          const chosen = domainPool[rotIdx++ % domainPool.length];
          recordCellFill(entity, r, col, cur, chosen, 'mode');
        }
        continue;
      }

      // Step 8: WORD-BASED high-cardinality free text or missing semantic values -> collect LLM tasks
      const contextCols = idAndKeyCols
        .filter((k) => k !== col)
        .concat(cols.filter((c) => c !== col && !idAndKeyCols.includes(c)))
        .filter((v, idx, arr) => arr.indexOf(v) === idx)
        .slice(0, 4);
      const samples = sortedCounts
        .slice(0, 10)
        .map((entry) => String(entry.val))
        .filter((s) => s.trim().length > 0 && !isBannedFillValue(s));

      entityLlmCols.push({
        entity,
        column: col,
        rowIndices: afterLookupNulls,
        contextCols,
        samples,
        profile,
        neighborRows,
        isEmptyColumn: false,
      });
    }

    if (entityLlmCols.length === 0) {
      completedEntities.push(entity);
    } else {
      pendingLlmTasks.push(...entityLlmCols);
    }
  }

  const usedValuesByCol: Record<string, string[]> = {};
  for (const [k, set] of usedSets.entries()) {
    usedValuesByCol[k] = [...set];
  }

  return {
    tables: workingTables,
    columnsByEntity,
    fillEntries,
    filledCellMethods,
    filledCellReasons,
    domains,
    pendingLlmTasks,
    completedEntities,
    columnProfiles,
    usedValuesByCol,
    validParentIdsByCol,
    nullsBefore,
    totalRowsProcessed,
    rulesDurationMs: performance.now() - startedMs,
  };
}

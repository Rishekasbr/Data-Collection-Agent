import type {
  ConsolidatedEntity,
  ConsolidatedColumn,
  ConsolidatedRelationship,
  SchemaUncertainty,
} from '../types/schema';
import type { DatasetInfo } from '../types';

/**
 * Common non-relational attribute names that appear across multiple tables
 * but should NEVER be treated as relational join keys unless explicitly flagged as PK/FK.
 */
const GENERIC_NON_RELATIONAL_COLUMNS = new Set([
  'status', 'state', 'created_at', 'updated_at', 'modified_at', 'deleted_at',
  'created_by', 'updated_by', 'creation_date', 'modified_date', 'update_date',
  'date', 'datetime', 'timestamp', 'time', 'year', 'month', 'day', 'quarter',
  'description', 'desc', 'details', 'detail', 'comment', 'comments', 'notes',
  'note', 'remarks', 'remark', 'memo', 'text', 'message', 'reason',
  'amount', 'total', 'subtotal', 'tax', 'tax_amount', 'discount', 'price',
  'unit_price', 'cost', 'unit_cost', 'rate', 'value', 'balance', 'fee',
  'quantity', 'qty', 'count', 'units', 'volume', 'weight', 'size',
  'is_active', 'active', 'enabled', 'flag', 'is_deleted', 'is_default',
  'name', 'first_name', 'last_name', 'full_name', 'title', 'label',
  'type', 'category', 'kind', 'genre', 'class', 'classification', 'group',
  'index', 'idx', 'seq', 'sequence', 'row_num', 'line_num', 'sort_order',
  'url', 'website', 'email', 'phone', 'address', 'city', 'state_province',
  'country', 'zip', 'zip_code', 'postal_code', 'latitude', 'longitude'
]);

/**
 * Identifier suffix and prefix patterns that strongly indicate business key columns.
 */
const IDENTIFIER_SUFFIXES = [
  '_id', '_number', '_no', '_num', '_code', '_key', '_ref', '_pk', '_fk',
  'id', 'number', 'no', 'num', 'code', 'key'
];

/**
 * Common acronym and business vocabulary mapping for canonical identifier normalization.
 */
const ACRONYM_MAP: Record<string, string> = {
  po: 'purchase_order',
  so: 'sales_order',
  pr: 'purchase_requisition',
  inv: 'invoice',
  cus: 'customer',
  cust: 'customer',
  customer: 'customer',
  client: 'customer',
  cli: 'customer',
  vend: 'vendor',
  vendor: 'vendor',
  supp: 'supplier',
  supplier: 'supplier',
  emp: 'employee',
  employee: 'employee',
  dept: 'department',
  department: 'department',
  prod: 'product',
  item: 'product',
  art: 'article',
  sku: 'product',
  ord: 'order',
  txn: 'transaction',
  trans: 'transaction',
  acc: 'account',
  acct: 'account',
  org: 'organization',
  loc: 'location',
  wh: 'warehouse',
  ship: 'shipment',
  pay: 'payment',
  pat: 'patient',
  doc: 'doctor',
  dr: 'doctor',
  appt: 'appointment',
  rx: 'prescription',
  presc: 'prescription',
};

const FK_COLUMN_SUFFIX_REGEX = /_(id|fk|key|ref|no|num|number|code)$/i;

const DOMAIN_KEYWORDS: Record<string, { strong: string[]; medium: string[] }> = {
  healthcare: {
    strong: [
      'patient', 'patients', 'doctor', 'doctors', 'physician', 'physicians',
      'appointment', 'appointments', 'prescription', 'prescriptions', 'diagnosis',
      'diagnoses', 'hospital', 'clinic', 'clinical', 'medical', 'medication',
      'pharmacy', 'ehr', 'mrn', 'ward', 'nurse', 'nurses', 'radiology',
      'pathology', 'lab_test', 'lab_result', 'healthcare', 'health_record',
    ],
    medium: [
      'dosage', 'symptom', 'symptoms', 'treatment', 'therapy', 'allergy',
      'allergies', 'blood_type', 'blood_pressure', 'heart_rate', 'specialty',
      'specialization', 'icd_code', 'diagnosis_code', 'admission_date',
      'discharge_date', 'visit_date', 'clinic_id', 'patient_id', 'doctor_id',
      'appointment_id', 'prescription_id', 'cardiologist', 'cardiology',
      'dermatology', 'pediatrics', 'neurology', 'amoxicillin', 'ibuprofen',
      'paracetamol', 'mri', 'xray',
    ],
  },
  manufacturing: {
    strong: [
      'manufacturing', 'factory', 'plant', 'bom', 'bill_of_materials',
      'work_order', 'work_orders', 'production', 'production_order',
      'raw_material', 'raw_materials', 'machinery', 'machine', 'machines',
      'workstation', 'workstations', 'assembly', 'fabrication', 'tooling',
      'quality_control', 'quality_inspection', 'goods_receipt', 'goods_receipts',
      'purchase_order', 'purchase_orders', 'supplier', 'suppliers',
      'warehouse', 'warehouses', 'inventory',
    ],
    medium: [
      'material_id', 'part_number', 'part_no', 'lot_number', 'batch_no',
      'batch_number', 'scrap', 'defect', 'downtime', 'shift', 'operator',
      'cycle_time', 'yield', 'lead_time', 'po_number', 'supplier_id',
      'vendor_id', 'cus_id', 'client_id', 'unit_cost', 'reorder_level',
      'cnc', 'lathe', 'welding', 'steel', 'aluminum', 'alloy', 'pcb',
    ],
  },
  ecommerce: {
    strong: [
      'cart', 'carts', 'checkout', 'product_category', 'order_item',
      'order_items', 'order_payment', 'order_payments', 'order_review',
      'order_reviews', 'wishlist', 'marketplace', 'seller', 'sellers',
      'storefront', 'retail', 'ecommerce', 'olist',
    ],
    medium: [
      'coupon', 'promo_code', 'freight_value', 'payment_installments',
      'shipping_limit_date', 'product_weight', 'brand', 'merchant',
    ],
  },
  finance: {
    strong: [
      'ledger', 'journal_entry', 'bank_account', 'bank_accounts',
      'transaction', 'transactions', 'mortgage', 'loan', 'loans',
      'portfolio', 'asset', 'assets', 'equity', 'forex', 'banking', 'fiscal',
    ],
    medium: [
      'debit', 'credit', 'iban', 'swift', 'routing_number', 'interest_rate',
      'account_balance', 'currency_code',
    ],
  },
  education: {
    strong: [
      'student', 'students', 'course', 'courses', 'enrollment', 'enrollments',
      'curriculum', 'faculty', 'professor', 'transcript', 'classroom',
      'semester', 'university', 'school',
    ],
    medium: ['gpa', 'tuition', 'student_id', 'course_id', 'credits', 'campus'],
  },
  hr: {
    strong: [
      'employee', 'employees', 'attendance', 'leave_request', 'payroll',
      'recruitment', 'candidate', 'applicant', 'job_posting', 'designation',
      'department', 'departments', 'onboarding',
    ],
    medium: [
      'employee_id', 'hire_date', 'salary', 'bonus', 'manager_id',
      'termination_date', 'leave_balance',
    ],
  },
  logistics: {
    strong: [
      'shipment', 'shipments', 'freight', 'carrier', 'fleet', 'vehicle',
      'vehicles', 'driver', 'drivers', 'manifest', 'consignment', 'customs',
      'waypoint', 'logistics',
    ],
    medium: [
      'tracking_number', 'waybill', 'bill_of_lading', 'container_id',
    ],
  },
  insurance: {
    strong: [
      'policy', 'policies', 'policyholder', 'claim', 'claims',
      'underwriting', 'actuarial', 'premium', 'beneficiary', 'deductible',
      'coverage',
    ],
    medium: ['policy_id', 'claim_id', 'policy_number'],
  },
};

function singularWord(w: string): string {
  if (w.endsWith('ies') && w.length > 3) return w.slice(0, -3) + 'y';
  if (w.endsWith('ses') || w.endsWith('xes') || w.endsWith('ches') || w.endsWith('shes')) {
    return w.slice(0, -2);
  }
  if (w.endsWith('s') && !/(ss|us|is)$/.test(w) && w.length > 3) return w.slice(0, -1);
  return w;
}

function tokenizeSignals(texts: string[]): Set<string> {
  const out = new Set<string>();
  for (const raw of texts) {
    if (!raw) continue;
    const spaced = raw
      .replace(/\.csv$/i, '')
      .replace(/([a-z])([A-Z])/g, '$1 $2')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
    if (!spaced) continue;
    const words = spaced.split(/\s+/).filter(Boolean);
    const fullSnake = words.join('_');
    out.add(fullSnake);
    out.add(words.map(singularWord).join('_'));
    for (let i = 0; i < words.length; i++) {
      out.add(words[i]);
      out.add(singularWord(words[i]));
      if (i + 1 < words.length) {
        out.add(`${words[i]}_${words[i + 1]}`);
        out.add(`${singularWord(words[i])}_${singularWord(words[i + 1])}`);
      }
    }
  }
  return out;
}

export function detectDomainFromSignals(signals: {
  tableNames: string[];
  columnNames: string[];
  sampleValues: string[];
}): { domain: string; score: number } {
  const tableTokens = tokenizeSignals(signals.tableNames);
  const colTokens = tokenizeSignals(signals.columnNames);
  const sampleTokens = tokenizeSignals(signals.sampleValues);

  const scores: Array<{ domain: string; score: number }> = [];

  for (const [domain, kw] of Object.entries(DOMAIN_KEYWORDS)) {
    let score = 0;
    for (const term of kw.strong) {
      if (tableTokens.has(term)) score += 3;
      else if (colTokens.has(term)) score += 2;
      else if (sampleTokens.has(term)) score += 1;
    }
    for (const term of kw.medium) {
      if (tableTokens.has(term)) score += 2;
      else if (colTokens.has(term)) score += 2;
      else if (sampleTokens.has(term)) score += 1;
    }
    if (score > 0) {
      scores.push({ domain, score });
    }
  }

  scores.sort((a, b) => b.score - a.score);
  if (scores.length === 0) return { domain: 'unknown', score: 0 };

  const top = scores[0];
  const second = scores[1];
  if (top.score < 3) return { domain: 'unknown', score: top.score };
  if (second && top.score - second.score < 2) return { domain: 'unknown', score: top.score };

  return top;
}

interface SampleColumnData {
  values: Set<string>;
  list: string[];
  isTruncated: boolean;
}

function normalizeSampleVal(val: unknown): string {
  if (val === null || val === undefined) return '';
  const s = String(val).trim();
  if (!s || /^(null|na|n\/a|nan|#n\/a|none)$/i.test(s)) return '';
  return s;
}

function buildDatasetContext(
  entities: ConsolidatedEntity[],
  uploadedDatasets?: DatasetInfo[]
): {
  entityDatasets: Map<string, Set<string>>;
  domainMode: 'same' | 'different';
  sampleDataMap: Map<string, SampleColumnData>;
} {
  const entityDatasets = new Map<string, Set<string>>();
  const datasetSignals = new Map<string, { tableNames: Set<string>; columnNames: Set<string>; sampleValues: string[] }>();
  const sampleDataMap = new Map<string, SampleColumnData>();

  const ensureDsSignal = (ds: string) => {
    const key = ds.trim();
    if (!datasetSignals.has(key)) {
      datasetSignals.set(key, { tableNames: new Set(), columnNames: new Set(), sampleValues: [] });
    }
    return datasetSignals.get(key)!;
  };

  const addEntDataset = (entName: string, ds: string) => {
    const cleanDs = ds.trim();
    if (!cleanDs) return;
    const key = entName.toLowerCase().trim();
    if (!entityDatasets.has(key)) entityDatasets.set(key, new Set());
    entityDatasets.get(key)!.add(cleanDs);
  };

  const cleanTblName = (t: string) => t.toLowerCase().trim().replace(/\.csv$/i, '');

  const tableToDatasets = new Map<string, string[]>();
  if (Array.isArray(uploadedDatasets)) {
    for (const ds of uploadedDatasets) {
      const dsName = (ds.dataset_name || '').trim();
      if (!dsName) continue;
      const sig = ensureDsSignal(dsName);

      for (const tbl of ds.tables || []) {
        const tClean = cleanTblName(tbl.table_name || '');
        if (!tClean) continue;
        sig.tableNames.add(tbl.table_name);
        (tbl.columns || []).forEach((c) => sig.columnNames.add(c));

        if (!tableToDatasets.has(tClean)) tableToDatasets.set(tClean, []);
        tableToDatasets.get(tClean)!.push(dsName);

        const rows = Array.isArray(tbl.sample_rows) ? tbl.sample_rows : [];
        const isTruncated =
          typeof tbl.total_data_rows === 'number' && tbl.total_data_rows > rows.length;

        const colNames = tbl.columns || [];
        for (const row of rows) {
          if (Array.isArray(row)) {
            row.forEach((cell, idx) => {
              const colName = colNames[idx];
              const cleanVal = normalizeSampleVal(cell);
              if (cleanVal) {
                sig.sampleValues.push(cleanVal);
                if (colName) {
                  const colKey = `${tClean}::${colName.toLowerCase().trim()}`;
                  if (!sampleDataMap.has(colKey)) {
                    sampleDataMap.set(colKey, { values: new Set(), list: [], isTruncated });
                  }
                  const entry = sampleDataMap.get(colKey)!;
                  if (!entry.values.has(cleanVal)) {
                    entry.values.add(cleanVal);
                    entry.list.push(cleanVal);
                  }
                }
              }
            });
          } else if (row && typeof row === 'object') {
            for (const [colName, cell] of Object.entries(row)) {
              const cleanVal = normalizeSampleVal(cell);
              if (cleanVal) {
                sig.sampleValues.push(cleanVal);
                const colKey = `${tClean}::${colName.toLowerCase().trim()}`;
                if (!sampleDataMap.has(colKey)) {
                  sampleDataMap.set(colKey, { values: new Set(), list: [], isTruncated });
                }
                const entry = sampleDataMap.get(colKey)!;
                if (!entry.values.has(cleanVal)) {
                  entry.values.add(cleanVal);
                  entry.list.push(cleanVal);
                }
              }
            }
          }
        }
      }
    }
  }

  for (const ent of entities) {
    const entKey = cleanTblName(ent.name);

    for (const st of ent.source_tables || []) {
      const ds = (st.dataset || '').trim();
      const tbl = st.table || ent.name;
      if (ds) {
        addEntDataset(ent.name, ds);
        const sig = ensureDsSignal(ds);
        sig.tableNames.add(tbl);
        ent.columns.forEach((c) => sig.columnNames.add(c.name));
      }
    }

    for (const col of ent.columns) {
      for (const src of col.sources || []) {
        const ds = (src.dataset || '').trim();
        if (ds) {
          addEntDataset(ent.name, ds);
          const sig = ensureDsSignal(ds);
          if (src.table) sig.tableNames.add(src.table);
          sig.columnNames.add(src.column || col.name);
        }
      }
    }

    const candidateTbls = [
      entKey,
      ...(ent.source_tables || []).map((st) => cleanTblName(st.table)),
    ].filter(Boolean);
    for (const cand of candidateTbls) {
      const matchedDsList = tableToDatasets.get(cand);
      if (matchedDsList) {
        matchedDsList.forEach((dsName) => addEntDataset(ent.name, dsName));
      }
      if (cand !== entKey) {
        for (const col of ent.columns) {
          const srcSampleKey = `${cand}::${col.name.toLowerCase().trim()}`;
          const entSampleKey = `${entKey}::${col.name.toLowerCase().trim()}`;
          if (!sampleDataMap.has(entSampleKey) && sampleDataMap.has(srcSampleKey)) {
            sampleDataMap.set(entSampleKey, sampleDataMap.get(srcSampleKey)!);
          }
        }
      }
    }
  }

  const allDatasetNames = Array.from(datasetSignals.keys()).filter(Boolean);
  if (allDatasetNames.length <= 1) {
    return { entityDatasets, domainMode: 'same', sampleDataMap };
  }

  const detectedDomains = allDatasetNames.map((ds) => {
    const sig = datasetSignals.get(ds)!;
    return detectDomainFromSignals({
      tableNames: Array.from(sig.tableNames),
      columnNames: Array.from(sig.columnNames),
      sampleValues: sig.sampleValues,
    }).domain;
  });

  const firstDomain = detectedDomains[0];
  const allSameClearDomain =
    firstDomain !== 'unknown' && detectedDomains.every((d) => d === firstDomain);

  return {
    entityDatasets,
    domainMode: allSameClearDomain ? 'same' : 'different',
    sampleDataMap,
  };
}

function shareAnyDataset(
  entA: string,
  entB: string,
  entityDatasets: Map<string, Set<string>>
): boolean {
  const setA = entityDatasets.get(entA.toLowerCase().trim());
  const setB = entityDatasets.get(entB.toLowerCase().trim());
  if (!setA || !setB || setA.size === 0 || setB.size === 0) return false;
  for (const ds of setA) {
    if (setB.has(ds)) return true;
  }
  return false;
}

function fkColumnMatchesTargetEntity(fkColName: string, targetEntityName: string): boolean {
  const cleanFk = fkColName
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');

  if (/^(id|uuid|guid|code|key|pk)$/.test(cleanFk)) return false;
  if (!FK_COLUMN_SUFFIX_REGEX.test(cleanFk)) return false;

  const baseFk = cleanFk.replace(FK_COLUMN_SUFFIX_REGEX, '').replace(/^_+|_+$/g, '');
  if (!baseFk || baseFk.length < 2) return false;

  const canonicalFk = ACRONYM_MAP[baseFk] || singularWord(baseFk);
  const { tokens, singular, acronym } = extractEntityTokens(targetEntityName);

  for (const tok of tokens) {
    const cleanTok = tok.replace(/[^a-z0-9]+/g, '_');
    const canonicalTok = ACRONYM_MAP[cleanTok] || singularWord(cleanTok);
    if (
      baseFk === cleanTok ||
      baseFk === canonicalTok ||
      canonicalFk === cleanTok ||
      canonicalFk === canonicalTok ||
      singular === baseFk ||
      singular === canonicalFk ||
      (acronym.length >= 2 && baseFk === acronym)
    ) {
      return true;
    }
  }
  return false;
}

function hasCompatibleSampleValues(
  childEntity: string,
  childCol: string,
  parentEntity: string,
  parentCol: string,
  sampleDataMap: Map<string, SampleColumnData>
): boolean {
  const childData = sampleDataMap.get(`${childEntity.toLowerCase().trim()}::${childCol.toLowerCase().trim()}`);
  const parentData = sampleDataMap.get(`${parentEntity.toLowerCase().trim()}::${parentCol.toLowerCase().trim()}`);

  if (!childData || !parentData || childData.list.length === 0 || parentData.list.length === 0) {
    return true;
  }

  let hasOverlap = false;
  for (const v of childData.list) {
    if (parentData.values.has(v)) {
      hasOverlap = true;
      break;
    }
  }
  if (hasOverlap) return true;

  if (!parentData.isTruncated) {
    return false;
  }

  const allInts = (arr: string[]) => arr.every((s) => /^-?\d+$/.test(s));
  if (allInts(childData.list) && allInts(parentData.list)) return true;

  const extractPrefix = (s: string) => {
    const m = s.match(/^([A-Za-z_-]+)\d+$/);
    return m ? m[1].toLowerCase() : null;
  };
  const childPrefixes = new Set(childData.list.map(extractPrefix).filter(Boolean));
  const parentPrefixes = new Set(parentData.list.map(extractPrefix).filter(Boolean));
  if (childPrefixes.size > 0 && parentPrefixes.size > 0) {
    for (const p of childPrefixes) {
      if (parentPrefixes.has(p)) return true;
    }
    return false;
  }

  return allInts(childData.list) === allInts(parentData.list);
}

function isEntityPrimaryKeyColumn(entity: ConsolidatedEntity, col: ConsolidatedColumn): boolean {
  const colLower = col.name.toLowerCase().trim().replace(/[^a-z0-9]+/g, '_');
  const { singular, acronym } = extractEntityTokens(entity.name);
  return Boolean(
    col.is_primary_key ||
      entity.primary_keys?.some((pk) => pk.toLowerCase().trim() === col.name.toLowerCase().trim()) ||
      colLower === 'id' ||
      colLower === 'uuid' ||
      colLower === `${singular}_id` ||
      (acronym.length >= 2 && colLower === `${acronym}_id`)
  );
}

function isValidSchemaStatedDeclaredRel(
  rel: ConsolidatedRelationship,
  entities: ConsolidatedEntity[],
  entityDatasets: Map<string, Set<string>>,
  domainMode: 'same' | 'different',
  sampleDataMap: Map<string, SampleColumnData>
): boolean {
  if (domainMode === 'same') return true;

  const srcColLower = (rel.source_column || '').toLowerCase().trim();
  const tgtColLower = (rel.target_column || '').toLowerCase().trim();

  // Remove ALL id -> id links (both across and within datasets) in DIFFERENT domain mode
  if (srcColLower === tgtColLower && /^(?:id|uuid|guid|code|key|pk)$/.test(srcColLower)) {
    return false;
  }

  const srcEnt = entities.find((e) => e.name.toLowerCase().trim() === rel.source_entity.toLowerCase().trim());
  const tgtEnt = entities.find((e) => e.name.toLowerCase().trim() === rel.target_entity.toLowerCase().trim());
  if (!srcEnt || !tgtEnt) return false;
  if (srcEnt.name === tgtEnt.name && srcColLower === tgtColLower) return false;

  if (srcColLower === tgtColLower && GENERIC_NON_RELATIONAL_COLUMNS.has(srcColLower)) {
    return false;
  }

  const srcCol = srcEnt.columns.find((c) => c.name.toLowerCase().trim() === srcColLower);
  const tgtCol = tgtEnt.columns.find((c) => c.name.toLowerCase().trim() === tgtColLower);

  const sameDataset = shareAnyDataset(srcEnt.name, tgtEnt.name, entityDatasets);
  const hasExplicitDatasetInfo =
    (entityDatasets.get(srcEnt.name.toLowerCase().trim())?.size || 0) > 0 &&
    (entityDatasets.get(tgtEnt.name.toLowerCase().trim())?.size || 0) > 0;

  const isExplicitConstraint = Boolean(
    rel.reason &&
      (/Declared entity foreign key/i.test(rel.reason) ||
        /Column foreign key reference/i.test(rel.reason))
  );
  if (hasExplicitDatasetInfo && !sameDataset && !isExplicitConstraint) {
    return false;
  }

  if (srcColLower === tgtColLower && FK_COLUMN_SUFFIX_REGEX.test(srcColLower)) {
    const srcMatches = fkColumnMatchesTargetEntity(srcColLower, tgtEnt.name);
    const tgtMatches = fkColumnMatchesTargetEntity(tgtColLower, srcEnt.name);
    if (!srcMatches && !tgtMatches && !isExplicitConstraint) {
      return false;
    }
  }

  const srcIsPk = srcCol ? isEntityPrimaryKeyColumn(srcEnt, srcCol) : false;
  const tgtIsPk = tgtCol ? isEntityPrimaryKeyColumn(tgtEnt, tgtCol) : false;

  const srcFkToTgtPk =
    tgtIsPk &&
    (fkColumnMatchesTargetEntity(srcColLower, tgtEnt.name) ||
      Boolean(srcCol?.is_foreign_key && FK_COLUMN_SUFFIX_REGEX.test(srcColLower)) ||
      isExplicitConstraint) &&
    hasCompatibleSampleValues(srcEnt.name, srcColLower, tgtEnt.name, tgtColLower, sampleDataMap);

  const tgtFkToSrcPk =
    srcIsPk &&
    (fkColumnMatchesTargetEntity(tgtColLower, srcEnt.name) ||
      Boolean(tgtCol?.is_foreign_key && FK_COLUMN_SUFFIX_REGEX.test(tgtColLower)) ||
      isExplicitConstraint) &&
    hasCompatibleSampleValues(tgtEnt.name, tgtColLower, srcEnt.name, srcColLower, sampleDataMap);

  return srcFkToTgtPk || tgtFkToSrcPk;
}

/**
 * Check if a column name represents a potential business identifier or key.
 */
export function isIdentifierColumn(col: ConsolidatedColumn): boolean {
  if (col.is_primary_key || col.is_foreign_key) return true;

  const clean = col.name.trim().toLowerCase();
  if (GENERIC_NON_RELATIONAL_COLUMNS.has(clean)) return false;

  // Exact ID / Key tokens
  if (clean === 'id' || clean === 'uuid' || clean === 'guid' || clean === 'code' || clean === 'key') {
    return true;
  }

  // Suffix checks (e.g. po_number, customer_id, order_no, vendor_code)
  for (const sfx of IDENTIFIER_SUFFIXES) {
    if (clean.endsWith(sfx)) return true;
  }

  // Prefix checks (e.g. id_customer, no_po)
  if (clean.startsWith('id_') || clean.startsWith('no_') || clean.startsWith('num_')) {
    return true;
  }

  return false;
}

/**
 * Categorize SQL / schema data types into broad compatibility buckets.
 */
export function normalizeDataType(typeStr: string): 'numeric' | 'string' | 'temporal' | 'boolean' | 'unknown' {
  const t = (typeStr || '').trim().toLowerCase();
  if (
    t.includes('int') ||
    t.includes('float') ||
    t.includes('double') ||
    t.includes('decimal') ||
    t.includes('numeric') ||
    t.includes('real') ||
    t.includes('number')
  ) {
    return 'numeric';
  }
  if (
    t.includes('char') ||
    t.includes('varchar') ||
    t.includes('text') ||
    t.includes('string') ||
    t.includes('uuid') ||
    t.includes('guid')
  ) {
    return 'string';
  }
  if (t.includes('date') || t.includes('time') || t.includes('timestamp')) {
    return 'temporal';
  }
  if (t.includes('bool')) {
    return 'boolean';
  }
  return 'unknown';
}

/**
 * Check if two column data types are compatible for a valid relationship.
 */
export function areDataTypesCompatible(typeA: string, typeB: string): boolean {
  const catA = normalizeDataType(typeA);
  const catB = normalizeDataType(typeB);

  // Both same category
  if (catA === catB && catA !== 'unknown') return true;

  // Unknown can pair with numeric or string (schema agents sometimes omit types)
  if (catA === 'unknown' || catB === 'unknown') return true;

  // String and numeric can occasionally match when identifiers like PO_Number or Vendor_ID are stored as VARCHAR in one table and INT in another
  if ((catA === 'string' && catB === 'numeric') || (catA === 'numeric' && catB === 'string')) {
    return true;
  }

  // Temporal and boolean never match relational identifiers
  return false;
}

/**
 * Extract tokens from table/entity name to assist in PK-FK mapping.
 * E.g. "Purchase Orders" -> ["purchase", "order", "purchase_order", "po"]
 */
export function extractEntityTokens(entityName: string): {
  tokens: string[];
  singular: string;
  acronym: string;
} {
  const clean = entityName
    .toLowerCase()
    .replace(/\.csv$/i, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

  const words = clean.split(/\s+/).filter(Boolean);
  const singularWords = words.map((w) => (w.endsWith('s') && w.length > 3 ? w.slice(0, -1) : w));
  const singular = singularWords.join('_');
  const acronym = words.map((w) => w[0]).join('');

  const tokens = new Set<string>();
  tokens.add(clean.replace(/\s+/g, '_'));
  tokens.add(singular);
  if (acronym.length >= 2) tokens.add(acronym);

  words.forEach((w) => {
    tokens.add(w);
    if (w.endsWith('s') && w.length > 3) tokens.add(w.slice(0, -1));
  });

  return {
    tokens: Array.from(tokens),
    singular,
    acronym,
  };
}

/**
 * Convert a column name to a normalized canonical identifier for semantic matching.
 * E.g., 'PO_Number', 'po_no', 'purchase_order_id' -> 'purchase_order_id'
 * E.g., 'customer_id', 'cust_id', 'cust_no' -> 'customer_id'
 */
export function getCanonicalIdentifier(colName: string): string {
  let clean = colName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');

  // Normalize suffix to standard _id
  clean = clean
    .replace(/_(number|no|num|code|key|ref|pk|fk)$/, '_id')
    .replace(/(number|no|num|code|key|ref|pk|fk)$/, '_id');

  // Replace recognized acronym prefixes
  const parts = clean.split('_');
  if (parts.length > 1 && ACRONYM_MAP[parts[0]]) {
    parts[0] = ACRONYM_MAP[parts[0]];
    clean = parts.join('_');
  }

  return clean;
}

/**
 * Detect missing table relationships and reconcile with existing ones.
 * Links related columns (e.g. PO_Number in Purchase Orders with PO_Number in Invoices)
 * and distinguishes confirmed from suggested relationships with evidence.
 */
export function detectMissingRelationships(
  entities: ConsolidatedEntity[],
  existingRelationships: ConsolidatedRelationship[],
  options?: { uploadedDatasets?: DatasetInfo[] }
): {
  enrichedRelationships: ConsolidatedRelationship[];
  newUncertainties: SchemaUncertainty[];
  domainMode: 'same' | 'different';
} {
  const { entityDatasets, domainMode, sampleDataMap } = buildDatasetContext(
    entities,
    options?.uploadedDatasets
  );

  const filteredExisting = existingRelationships.filter((rel) =>
    isValidSchemaStatedDeclaredRel(rel, entities, entityDatasets, domainMode, sampleDataMap)
  );

  const enrichedRelationships: ConsolidatedRelationship[] = [...filteredExisting];
  const newUncertainties: SchemaUncertainty[] = [];

  // Track existing relationship connections to avoid duplicates (bidirectional)
  const existingLinks = new Set<string>();
  for (const rel of filteredExisting) {
    const sEnt = rel.source_entity.toLowerCase().trim();
    const sCol = rel.source_column.toLowerCase().trim();
    const tEnt = rel.target_entity.toLowerCase().trim();
    const tCol = rel.target_column.toLowerCase().trim();

    existingLinks.add(`${sEnt}::${sCol}->${tEnt}::${tCol}`);
    existingLinks.add(`${tEnt}::${tCol}->${sEnt}::${sCol}`);
    // Also track entity-pair signature if columns are present
    existingLinks.add(`${sEnt}.${sCol}==${tEnt}.${tCol}`);
    existingLinks.add(`${tEnt}.${tCol}==${sEnt}.${sCol}`);
  }

  let autoRelIndex = filteredExisting.length + 1;

  // Helper to test if a pair is already linked
  const isAlreadyLinked = (entA: string, colA: string, entB: string, colB: string): boolean => {
    const a = entA.toLowerCase().trim();
    const ca = colA.toLowerCase().trim();
    const b = entB.toLowerCase().trim();
    const cb = colB.toLowerCase().trim();
    return (
      existingLinks.has(`${a}::${ca}->${b}::${cb}`) ||
      existingLinks.has(`${b}::${cb}->${a}::${ca}`) ||
      existingLinks.has(`${a}.${ca}==${b}.${cb}`) ||
      existingLinks.has(`${b}.${cb}==${a}.${ca}`)
    );
  };

  const markLinked = (entA: string, colA: string, entB: string, colB: string) => {
    const a = entA.toLowerCase().trim();
    const ca = colA.toLowerCase().trim();
    const b = entB.toLowerCase().trim();
    const cb = colB.toLowerCase().trim();
    existingLinks.add(`${a}::${ca}->${b}::${cb}`);
    existingLinks.add(`${b}::${cb}->${a}::${ca}`);
    existingLinks.add(`${a}.${ca}==${b}.${cb}`);
    existingLinks.add(`${b}.${cb}==${a}.${ca}`);
  };

  // Step A: Schema-stated connections inside the same dataset
  // (e.g. patient_id -> patients.id, cus_id -> clients.id, with compatible/matching sample values)
  for (let i = 0; i < entities.length; i++) {
    for (let j = 0; j < entities.length; j++) {
      if (i === j) continue;
      const childEnt = entities[i];
      const parentEnt = entities[j];

      const childDsCount = entityDatasets.get(childEnt.name.toLowerCase().trim())?.size || 0;
      const parentDsCount = entityDatasets.get(parentEnt.name.toLowerCase().trim())?.size || 0;
      if ((childDsCount > 0 || parentDsCount > 0) && !shareAnyDataset(childEnt.name, parentEnt.name, entityDatasets)) {
        continue;
      }

      const parentPkCols = parentEnt.columns.filter((c) => isEntityPrimaryKeyColumn(parentEnt, c));
      if (parentPkCols.length === 0) continue;

      for (const childCol of childEnt.columns) {
        if (GENERIC_NON_RELATIONAL_COLUMNS.has(childCol.name.toLowerCase().trim())) continue;
        if (!fkColumnMatchesTargetEntity(childCol.name, parentEnt.name)) continue;

        for (const parentCol of parentPkCols) {
          if (isAlreadyLinked(childEnt.name, childCol.name, parentEnt.name, parentCol.name)) continue;
          if (!areDataTypesCompatible(childCol.data_type, parentCol.data_type)) continue;
          if (!hasCompatibleSampleValues(childEnt.name, childCol.name, parentEnt.name, parentCol.name, sampleDataMap)) {
            continue;
          }

          childCol.is_foreign_key = true;
          enrichedRelationships.push({
            id: `rel-${autoRelIndex++}-${childEnt.name}-${parentEnt.name}-${childCol.name}`,
            source_entity: childEnt.name,
            source_column: childCol.name,
            target_entity: parentEnt.name,
            target_column: parentCol.name,
            type: '1:N',
            status: 'confirmed',
            reason: `Schema-stated FK: ${childEnt.name}.${childCol.name} references ${parentEnt.name}.${parentCol.name}`,
            confidence: 0.96,
            is_mapped_to_entities: true,
          });
          markLinked(childEnt.name, childCol.name, parentEnt.name, parentCol.name);
        }
      }
    }
  }

  // DIFFERENT or unclear domains: show ONLY schema-stated connections.
  if (domainMode === 'different') {
    return {
      enrichedRelationships,
      newUncertainties,
      domainMode,
    };
  }

  // Compare every entity pair (SAME domain heuristic key-matching)
  for (let i = 0; i < entities.length; i++) {
    for (let j = i + 1; j < entities.length; j++) {
      const entA = entities[i];
      const entB = entities[j];

      const entATokens = extractEntityTokens(entA.name);
      const entBTokens = extractEntityTokens(entB.name);

      for (const colA of entA.columns) {
        // Skip generic columns
        if (GENERIC_NON_RELATIONAL_COLUMNS.has(colA.name.toLowerCase().trim()) && !colA.is_primary_key && !colA.is_foreign_key) {
          continue;
        }

        for (const colB of entB.columns) {
          // Skip generic columns
          if (GENERIC_NON_RELATIONAL_COLUMNS.has(colB.name.toLowerCase().trim()) && !colB.is_primary_key && !colB.is_foreign_key) {
            continue;
          }

          if (isAlreadyLinked(entA.name, colA.name, entB.name, colB.name)) {
            continue;
          }

          // Data type compatibility check
          if (!areDataTypesCompatible(colA.data_type, colB.data_type)) {
            continue;
          }

          const nameA = colA.name.trim();
          const nameB = colB.name.trim();
          const cleanNameA = nameA.toLowerCase().replace(/[^a-z0-9]+/g, '');
          const cleanNameB = nameB.toLowerCase().replace(/[^a-z0-9]+/g, '');

          const isIdA = isIdentifierColumn(colA);
          const isIdB = isIdentifierColumn(colB);

          // ─── Pattern 1: Exact / Near-Exact Business Identifier Match (e.g. PO_Number in both tables) ───
          if (cleanNameA === cleanNameB && (isIdA || isIdB)) {
            // Determine primary (parent) entity vs child entity
            let parent = entA;
            let parentCol = colA;
            let child = entB;
            let childCol = colB;

            // If entB has primary key flag on this column, entB is parent
            if (colB.is_primary_key || (entB.primary_keys && entB.primary_keys.includes(colB.name))) {
              parent = entB;
              parentCol = colB;
              child = entA;
              childCol = colA;
            } else if (colA.is_primary_key || (entA.primary_keys && entA.primary_keys.includes(colA.name))) {
              parent = entA;
              parentCol = colA;
              child = entB;
              childCol = colB;
            } else {
              // Context check: does the column name start with or contain the parent table's acronym/name?
              // E.g. PO_Number matches "Purchase Orders" (acronym 'po')
              const aMatchesName = entATokens.tokens.some((tok) => cleanNameA.startsWith(tok.replace(/[^a-z0-9]/g, '')));
              const bMatchesName = entBTokens.tokens.some((tok) => cleanNameB.startsWith(tok.replace(/[^a-z0-9]/g, '')));

              if (bMatchesName && !aMatchesName) {
                parent = entB;
                parentCol = colB;
                child = entA;
                childCol = colA;
              } else {
                parent = entA;
                parentCol = colA;
                child = entB;
                childCol = colB;
              }
            }

            const isConfirmed = Boolean(parentCol.is_primary_key || childCol.is_foreign_key);
            const status = isConfirmed ? 'confirmed' : 'suggested';

            const reason = isConfirmed
              ? `Confirmed Key Link: '${parentCol.name}' matches between ${parent.name} (PK) and ${child.name} (compatible ${parentCol.data_type} types).`
              : `Suggested Business Identifier Link: Identical identifier '${parentCol.name}' found in both ${parent.name} and ${child.name} with matching ${parentCol.data_type} data types.`;

            enrichedRelationships.push({
              id: `rel-auto-${autoRelIndex++}-${parent.name}-${child.name}-${parentCol.name}`,
              source_entity: parent.name,
              source_column: parentCol.name,
              target_entity: child.name,
              target_column: childCol.name,
              type: '1:N',
              status,
              reason,
              confidence: isConfirmed ? 0.98 : 0.9,
              is_mapped_to_entities: true,
            });

            markLinked(parent.name, parentCol.name, child.name, childCol.name);
            continue;
          }

          // ─── Pattern 2: Entity Primary Key referenced as Foreign Key in child table ───
          // E.g. Customers.id or Customers.customer_id -> Orders.customer_id
          const checkPkFk = (
            pEnt: ConsolidatedEntity,
            pCol: ConsolidatedColumn,
            pTokens: ReturnType<typeof extractEntityTokens>,
            cEnt: ConsolidatedEntity,
            cCol: ConsolidatedColumn
          ): boolean => {
            if (!isIdentifierColumn(cCol)) return false;

            const cColLower = cCol.name.toLowerCase().replace(/[^a-z0-9]+/g, '_');
            const matchesEntity = pTokens.tokens.some((tok) => {
              if (tok.length < 2) return false;
              return cColLower.startsWith(tok + '_') || cColLower === tok || cColLower === tok + 'id';
            });

            if (!matchesEntity) return false;

            // pCol must specifically identify pEnt (not a foreign key pointing to a third entity)
            const pColLower = pCol.name.toLowerCase().replace(/[^a-z0-9]+/g, '_');
            const isEntitySpecificPk =
              pCol.is_primary_key ||
              (pEnt.primary_keys && pEnt.primary_keys.includes(pCol.name)) ||
              pColLower === 'id' ||
              pColLower === 'uuid' ||
              pColLower === `${pTokens.singular}_id` ||
              pColLower === `${pTokens.acronym}_id`;

            // pCol must match pEnt's identity (or generic 'id'/'uuid')
            const pColMatchesPEnt =
              pColLower === 'id' ||
              pColLower === 'uuid' ||
              pTokens.tokens.some((tok) => tok.length >= 2 && (pColLower.startsWith(tok + '_') || pColLower === tok || pColLower.startsWith(tok)));

            if (!isEntitySpecificPk || !pColMatchesPEnt) return false;

            const isConfirmed = Boolean(pCol.is_primary_key || cCol.is_foreign_key);
            const status = isConfirmed ? 'confirmed' : 'suggested';
            const reason = `Foreign Key Reference: ${cEnt.name}.${cCol.name} references ${pEnt.name}.${pCol.name} based on table entity naming and compatible ${pCol.data_type} types.`;

            enrichedRelationships.push({
              id: `rel-auto-${autoRelIndex++}-${pEnt.name}-${cEnt.name}-${cCol.name}`,
              source_entity: pEnt.name,
              source_column: pCol.name,
              target_entity: cEnt.name,
              target_column: cCol.name,
              type: '1:N',
              status,
              reason,
              confidence: isConfirmed ? 0.96 : 0.88,
              is_mapped_to_entities: true,
            });

            markLinked(pEnt.name, pCol.name, cEnt.name, cCol.name);
            return true;
          };

          if (checkPkFk(entA, colA, entATokens, entB, colB)) continue;
          if (checkPkFk(entB, colB, entBTokens, entA, colA)) continue;

          // ─── Pattern 3: Differently named columns representing the same business identifier ───
          // E.g. 'po_number' and 'po_no', or 'cust_code' and 'customer_id'
          if (isIdA && isIdB) {
            const canonA = getCanonicalIdentifier(colA.name);
            const canonB = getCanonicalIdentifier(colB.name);

            if (canonA && canonB && canonA === canonB) {
              let parent = entA;
              let parentCol = colA;
              let child = entB;
              let childCol = colB;

              if (colB.is_primary_key || entBTokens.tokens.some((t) => canonB.startsWith(t))) {
                parent = entB;
                parentCol = colB;
                child = entA;
                childCol = colA;
              }

              enrichedRelationships.push({
                id: `rel-auto-${autoRelIndex++}-${parent.name}-${child.name}-${parentCol.name}`,
                source_entity: parent.name,
                source_column: parentCol.name,
                target_entity: child.name,
                target_column: childCol.name,
                type: '1:N',
                status: 'suggested',
                reason: `Suggested Business Identifier Link: Differently named columns '${parentCol.name}' in ${parent.name} and '${childCol.name}' in ${child.name} represent the same business identifier (${canonA}) with compatible ${parentCol.data_type} data types.`,
                confidence: 0.85,
                is_mapped_to_entities: true,
              });

              markLinked(parent.name, parentCol.name, child.name, childCol.name);
              continue;
            }
          }
        }
      }
    }
  }

  // Final check: scan for candidate columns that had partial ambiguity and flag for review in uncertainties
  return {
    enrichedRelationships,
    newUncertainties,
    domainMode,
  };
}

/**
 * Validates that every relationship references genuine existing entities and columns.
 * If column or table name cases slightly differ, corrects them to exact entity casing.
 */
export function validateRelationships(
  relationships: ConsolidatedRelationship[],
  entities: ConsolidatedEntity[]
): ConsolidatedRelationship[] {
  const entityMap = new Map<string, ConsolidatedEntity>();
  for (const ent of entities) {
    entityMap.set(ent.name.toLowerCase().trim(), ent);
    entityMap.set(ent.id.toLowerCase().trim(), ent);
  }

  const validated: ConsolidatedRelationship[] = [];
  const seenPairKeys = new Set<string>();

  for (const rel of relationships) {
    const srcEntClean = (rel.source_entity || '').toLowerCase().trim();
    const tgtEntClean = (rel.target_entity || '').toLowerCase().trim();

    const srcEntity = entityMap.get(srcEntClean);
    const tgtEntity = entityMap.get(tgtEntClean);

    // If neither entity exists, skip invalid orphan relationship
    if (!srcEntity || !tgtEntity) {
      continue;
    }

    // Resolve column names case-insensitively
    const srcCol = srcEntity.columns.find(
      (c) => c.name.toLowerCase().trim() === (rel.source_column || '').toLowerCase().trim()
    );
    const tgtCol = tgtEntity.columns.find(
      (c) => c.name.toLowerCase().trim() === (rel.target_column || '').toLowerCase().trim()
    );

    const actualSourceCol = srcCol ? srcCol.name : rel.source_column;
    const actualTargetCol = tgtCol ? tgtCol.name : rel.target_column;

    const isMapped = Boolean(srcCol && tgtCol);

    // Prevent duplicate entries of the same link
    const pairKey = `${srcEntity.name}::${actualSourceCol}->${tgtEntity.name}::${actualTargetCol}`;
    if (seenPairKeys.has(pairKey)) {
      continue;
    }
    seenPairKeys.add(pairKey);

    validated.push({
      ...rel,
      source_entity: srcEntity.name,
      source_column: actualSourceCol,
      target_entity: tgtEntity.name,
      target_column: actualTargetCol,
      is_mapped_to_entities: isMapped,
    });
  }

  return validated;
}

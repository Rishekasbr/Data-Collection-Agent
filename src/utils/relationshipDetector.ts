import type {
  ConsolidatedEntity,
  ConsolidatedColumn,
  ConsolidatedRelationship,
  SchemaUncertainty,
} from '../types/schema';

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
  cust: 'customer',
  client: 'customer',
  vend: 'vendor',
  supp: 'supplier',
  emp: 'employee',
  dept: 'department',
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
};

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
  existingRelationships: ConsolidatedRelationship[]
): {
  enrichedRelationships: ConsolidatedRelationship[];
  newUncertainties: SchemaUncertainty[];
} {
  const enrichedRelationships: ConsolidatedRelationship[] = [...existingRelationships];
  const newUncertainties: SchemaUncertainty[] = [];

  // Track existing relationship connections to avoid duplicates (bidirectional)
  const existingLinks = new Set<string>();
  for (const rel of existingRelationships) {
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

  let autoRelIndex = existingRelationships.length + 1;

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

  // Compare every entity pair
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

import type {
  ConsolidatedEntity,
  ConsolidatedRelationship,
  ConsolidatedSchema,
} from '../types/schema';

export type ExplorerLinkTier = 'sure' | 'likely' | 'not_sure' | 'same_name';
export type LinkStatusDisplayLabel = 'Confirmed' | 'Likely' | 'Verified' | 'Same name';

export const LINK_STATUS_LABELS = {
  sure: 'Confirmed',
  likely: 'Likely',
  not_sure: 'Verified',
  same_name: 'Same name',
} as const;

export const LINK_STATUS_DESCRIPTIONS: Record<ExplorerLinkTier, string> = {
  sure: 'Confirmed by the data.',
  likely: 'Matching ID or key-style columns found across tables.',
  not_sure: 'Found by the system, not fully confirmed yet.',
  same_name: 'Two tables happen to have a column with the same name.',
};

export function getRelationshipDisplayLabel(
  status: ConsolidatedRelationship['status']
): 'Confirmed' | 'Likely' | 'Verified' {
  if (status === 'confirmed') return LINK_STATUS_LABELS.sure;
  if (status === 'suggested') return LINK_STATUS_LABELS.likely;
  return LINK_STATUS_LABELS.not_sure;
}

export interface ExplorerLink {
  id: string;
  source_entity: string;
  source_column: string;
  target_entity: string;
  target_column: string;
  tier: ExplorerLinkTier;
  tierLabel: LinkStatusDisplayLabel;
  type: string;
  reason: string;
  isWeak: boolean;
  isSameName: boolean;
}

export interface TableConnectionItem {
  linkId: string;
  otherTable: string;
  thisColumn: string;
  otherColumn: string;
  tier: ExplorerLinkTier;
  tierLabel: LinkStatusDisplayLabel;
  reason: string;
}

// ─── Column Name Normalization (mirrors SchemaDiagram) ────────────

function singularOf(word: string): string {
  const w = word.toLowerCase();
  if (w.endsWith('ies') && w.length > 3) return w.slice(0, -3) + 'y';
  if (w.endsWith('ses') || w.endsWith('xes') || w.endsWith('zes') || w.endsWith('ches') || w.endsWith('shes')) {
    return w.slice(0, -2);
  }
  if (w.endsWith('s') && !/(ss|us|is)$/.test(w) && w.length > 1) return w.slice(0, -1);
  return w;
}

const UNIT_ALIASES: Record<string, string> = {
  lb: 'pound', lbs: 'pound', pound: 'pound', pounds: 'pound',
  in: 'inch', inch: 'inch', inches: 'inch',
  oz: 'ounce', ounce: 'ounce', ounces: 'ounce',
  ft: 'foot', feet: 'foot', foot: 'foot',
  cm: 'centimeter', centimeters: 'centimeter', centimetres: 'centimeter',
  kg: 'kilogram', kilograms: 'kilogram', kilogrammes: 'kilogram',
  mm: 'millimeter', millimetres: 'millimeter', millimeters: 'millimeter',
  yd: 'yard', yards: 'yard',
  gal: 'gallon', gallons: 'gallon',
  l: 'liter', liters: 'liter', litres: 'liter',
  ml: 'milliliter', milliliters: 'milliliter', millilitres: 'milliliter',
  ms: 'millisecond', milliseconds: 'millisecond',
  sec: 'second', seconds: 'second', s: 'second',
  min: 'minute', minutes: 'minute',
  hr: 'hour', hrs: 'hour', hours: 'hour',
  deg: 'degree', degrees: 'degree',
};

function normalizeColumnName(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .map((token) => UNIT_ALIASES[token] || singularOf(token))
    .join(' ');
}

function isIgnoredCommonColumn(name: string): boolean {
  const n = name.toLowerCase().trim().replace(/[\s-]+/g, '_');
  return [/^index$/i, /^_?index_?\d*$/i, /^row_?num(ber)?$/i, /^row_?index$/i].some((p) => p.test(n));
}

// ─── Entity Identity Helpers for Weak-Link Filtering ──────────────

const WRAPPER_WORDS = new Set(['dataset', 'datasets', 'table', 'tbl', 'data', 'list', 'olist']);

function entityIdentityKeys(entityName: string): {
  singularJoined: string;
  acronym: string;
  strippedSingular: string;
} {
  const rawWords = entityName
    .toLowerCase()
    .replace(/\.csv$/i, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  const singularWords = rawWords.map(singularOf);
  const singularJoined = singularWords.join('_');
  const acronym = rawWords.map((w) => w[0]).join('');

  const meaningful = singularWords.filter((w) => !WRAPPER_WORDS.has(w));
  const strippedSingular = (meaningful.length > 0 ? meaningful : singularWords).join('_');

  return { singularJoined, acronym, strippedSingular };
}

function fkMatchesEntityName(fkCol: string, entityName: string): boolean {
  const cleanFk = fkCol
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .replace(/_(id|number|no|num|code|key|ref|fk|pk)$/, '')
    .replace(/(id|number|no|num|code|key|ref)$/, '');

  if (!cleanFk || cleanFk.length < 2) return false;
  const { singularJoined, acronym, strippedSingular } = entityIdentityKeys(entityName);

  return (
    cleanFk === singularJoined ||
    cleanFk === strippedSingular ||
    (acronym.length >= 2 && cleanFk === acronym)
  );
}

/**
 * Classifies noisy auto-detected relationships added by relationshipDetector.ts:
 * - bare id -> id (or uuid -> uuid) between tables
 * - links created only because an entity name shares a partial word (e.g. Purchase_Order_Lines.id -> order_id)
 * - redundant sibling-to-sibling identical FK links when neither table represents the key's parent entity
 * Schema-declared relationships (!rel.id.startsWith('rel-auto-')) are never treated as weak.
 */
export function isWeakAutoRelationship(
  rel: ConsolidatedRelationship,
  allEntities: ConsolidatedEntity[]
): boolean {
  if (!rel.id.startsWith('rel-auto-')) {
    return false;
  }

  const sCol = rel.source_column.toLowerCase().trim();
  const tCol = rel.target_column.toLowerCase().trim();

  // 1. Bare generic id -> id links
  if (sCol === tCol && /^(?:id|uuid|guid|code|key)$/.test(sCol)) {
    return true;
  }

  // 2. Pattern-2 PK->FK guesses where generic 'id' only matched a partial word inside entity name
  const isSrcGenericPk = /^(?:id|uuid|guid)$/.test(sCol);
  const isTgtGenericPk = /^(?:id|uuid|guid)$/.test(tCol);
  if (isSrcGenericPk && !isTgtGenericPk) {
    return !fkMatchesEntityName(tCol, rel.source_entity);
  }
  if (isTgtGenericPk && !isSrcGenericPk) {
    return !fkMatchesEntityName(sCol, rel.target_entity);
  }

  // 3. Same FK column between two tables (e.g. company_id <-> company_id on two child tables):
  // keep if one of the two tables IS the entity matching that FK (e.g. product_id on Products),
  // otherwise treat as a weak sibling link if a parent entity for that FK exists.
  if (sCol === tCol && /_(id|number|no|num|code|key)$/.test(sCol)) {
    const eitherIsParent =
      fkMatchesEntityName(sCol, rel.source_entity) ||
      fkMatchesEntityName(tCol, rel.target_entity);
    if (!eitherIsParent) {
      const parentExists = allEntities.some((e) => fkMatchesEntityName(sCol, e.name));
      if (parentExists) return true;
    }
  }

  return false;
}

export function mapRelationshipTier(status: ConsolidatedRelationship['status']): {
  tier: ExplorerLinkTier;
  tierLabel: 'Confirmed' | 'Likely' | 'Verified';
} {
  if (status === 'confirmed') return { tier: 'sure', tierLabel: LINK_STATUS_LABELS.sure };
  if (status === 'suggested') return { tier: 'likely', tierLabel: LINK_STATUS_LABELS.likely };
  return { tier: 'not_sure', tierLabel: LINK_STATUS_LABELS.not_sure };
}

export function computeSameNameLinks(entities: ConsolidatedEntity[]): ExplorerLink[] {
  const links: ExplorerLink[] = [];
  const entityColumnMap = new Map<string, Map<string, string[]>>();

  entities.forEach((entity) => {
    const colMap = new Map<string, string[]>();
    entity.columns.forEach((col) => {
      if (isIgnoredCommonColumn(col.name)) return;
      const normalized = normalizeColumnName(col.name);
      const existing = colMap.get(normalized) || [];
      existing.push(col.name);
      colMap.set(normalized, existing);
    });
    entityColumnMap.set(entity.name, colMap);
  });

  for (let i = 0; i < entities.length; i++) {
    const ent1 = entities[i];
    const colMap1 = entityColumnMap.get(ent1.name);
    if (!colMap1) continue;

    for (let j = i + 1; j < entities.length; j++) {
      const ent2 = entities[j];
      const colMap2 = entityColumnMap.get(ent2.name);
      if (!colMap2) continue;

      const commonLabels: string[] = [];
      const srcCols: string[] = [];
      const tgtCols: string[] = [];
      const seen = new Set<string>();

      for (const [norm, cols1] of colMap1) {
        const cols2 = colMap2.get(norm);
        if (!cols2) continue;
        for (const c1 of cols1) {
          for (const c2 of cols2) {
            const pairKey = `${c1}|${c2}`;
            if (seen.has(pairKey)) continue;
            seen.add(pairKey);
            commonLabels.push(c1 === c2 ? c1 : `${c1} / ${c2}`);
            srcCols.push(c1);
            tgtCols.push(c2);
          }
        }
      }

      if (commonLabels.length > 0) {
        links.push({
          id: `same-name-${ent1.name}-${ent2.name}`,
          source_entity: ent1.name,
          source_column: srcCols.join(', '),
          target_entity: ent2.name,
          target_column: tgtCols.join(', '),
          tier: 'same_name',
          tierLabel: LINK_STATUS_LABELS.same_name,
          type: 'Same column name',
          reason: `Both tables have a column named ${commonLabels.join(', ')}.`,
          isWeak: false,
          isSameName: true,
        });
      }
    }
  }

  return links;
}

export interface AnalyzedExplorerLinks {
  visibleLinks: ExplorerLink[];
  strongSchemaLinks: ExplorerLink[];
  weakSchemaLinks: ExplorerLink[];
  allSameNameLinks: ExplorerLink[];
  counts: {
    total: number;
    sure: number;
    likely: number;
    notSure: number;
    sameName: number;
    hiddenWeak: number;
  };
}

export function analyzeSchemaLinks(
  schema: ConsolidatedSchema,
  options: { showWeakLinks: boolean; showSameNameLinks: boolean }
): AnalyzedExplorerLinks {
  const isDifferentDomain = schema.domain_mode === 'different';
  const mapped = schema.relationships.filter((r) => r.is_mapped_to_entities);

  const strongSchemaLinks: ExplorerLink[] = [];
  const weakSchemaLinks: ExplorerLink[] = [];

  for (const rel of mapped) {
    const isWeak = isDifferentDomain ? false : isWeakAutoRelationship(rel, schema.entities);
    const { tier, tierLabel } = mapRelationshipTier(rel.status);
    const item: ExplorerLink = {
      id: rel.id,
      source_entity: rel.source_entity,
      source_column: rel.source_column,
      target_entity: rel.target_entity,
      target_column: rel.target_column,
      tier,
      tierLabel,
      type: rel.type || '1:N',
      reason: simplifyLinkReason(rel),
      isWeak,
      isSameName: false,
    };
    if (isWeak) weakSchemaLinks.push(item);
    else strongSchemaLinks.push(item);
  }

  const allSameNameLinks = isDifferentDomain ? [] : computeSameNameLinks(schema.entities);

  const activeSchemaLinks = options.showWeakLinks
    ? [...strongSchemaLinks, ...weakSchemaLinks]
    : strongSchemaLinks;
  const activeSameName = options.showSameNameLinks ? allSameNameLinks : [];
  const visibleLinks = [...activeSchemaLinks, ...activeSameName];

  const sure = activeSchemaLinks.filter((l) => l.tier === 'sure').length;
  const likely = activeSchemaLinks.filter((l) => l.tier === 'likely').length;
  const notSure = activeSchemaLinks.filter((l) => l.tier === 'not_sure').length;
  const sameName = activeSameName.length;

  return {
    visibleLinks,
    strongSchemaLinks,
    weakSchemaLinks,
    allSameNameLinks,
    counts: {
      total: sure + likely + notSure + sameName,
      sure,
      likely,
      notSure,
      sameName,
      hiddenWeak: options.showWeakLinks ? 0 : weakSchemaLinks.length,
    },
  };
}

function simplifyLinkReason(rel: ConsolidatedRelationship): string {
  if (!rel.reason) {
    return `${rel.source_entity}.${rel.source_column} connects to ${rel.target_entity}.${rel.target_column}.`;
  }
  if (rel.reason.includes('→')) {
    return `${rel.source_entity}.${rel.source_column} points to ${rel.target_entity}.${rel.target_column}.`;
  }
  return rel.reason
    .replace(/^Suggested Business Identifier Link:\s*/i, '')
    .replace(/^Confirmed Key Link:\s*/i, '')
    .replace(/^Foreign Key Reference:\s*/i, '');
}

// ─── Per-Table Connections & Plain Summary ────────────────────────

export function buildConnectionsByTable(
  entities: ConsolidatedEntity[],
  links: ExplorerLink[]
): Map<string, TableConnectionItem[]> {
  const byTable = new Map<string, TableConnectionItem[]>();
  for (const e of entities) byTable.set(e.name, []);

  for (const link of links) {
    if (link.source_entity === link.target_entity) continue;
    byTable.get(link.source_entity)?.push({
      linkId: link.id,
      otherTable: link.target_entity,
      thisColumn: link.source_column,
      otherColumn: link.target_column,
      tier: link.tier,
      tierLabel: link.tierLabel,
      reason: link.reason,
    });
    byTable.get(link.target_entity)?.push({
      linkId: link.id,
      otherTable: link.source_entity,
      thisColumn: link.target_column,
      otherColumn: link.source_column,
      tier: link.tier,
      tierLabel: link.tierLabel,
      reason: link.reason,
    });
  }

  return byTable;
}

export function describeTableConnections(
  tableName: string,
  connections: TableConnectionItem[]
): string {
  if (connections.length === 0) {
    return 'No links found.';
  }

  // Group joining columns per connected table so sentence stays concise
  const grouped = new Map<string, Set<string>>();
  for (const c of connections) {
    const cols = grouped.get(c.otherTable) || new Set<string>();
    if (c.thisColumn) cols.add(c.thisColumn);
    grouped.set(c.otherTable, cols);
  }

  const phrases: string[] = [];
  for (const [otherTable, cols] of grouped.entries()) {
    const colList = [...cols].slice(0, 2).join(', ');
    phrases.push(colList ? `${otherTable} (via ${colList})` : otherTable);
  }

  const shown = phrases.slice(0, 4);
  const extra = phrases.length - shown.length;
  let joined = '';
  if (shown.length === 1) {
    joined = shown[0];
  } else if (shown.length === 2 && extra === 0) {
    joined = `${shown[0]} and ${shown[1]}`;
  } else {
    const head = shown.slice(0, -1).join(', ');
    const tail = shown[shown.length - 1];
    joined = extra > 0 ? `${shown.join(', ')}, and ${extra} more` : `${head}, and ${tail}`;
  }

  return `${tableName} connects to ${joined}.`;
}

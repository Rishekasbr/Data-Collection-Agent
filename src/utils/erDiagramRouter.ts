import type { ConsolidatedEntity, ConsolidatedRelationship } from '../types/schema';

export interface DiagramCardDimensions {
  width: number;
  headerHeight: number;
  colsPaddingY: number;
  rowHeight: number;
}

export interface DiagramRect {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ResolvedConnection {
  id: string;
  fkEntity: string;
  fkColumn: string;
  pkEntity: string;
  pkColumn: string;
  status: ConsolidatedRelationship['status'];
  basis: string;
  isMapped: boolean;
}

export interface RoutedEdgePath {
  id: string;
  points: Array<{ x: number; y: number }>;
  pathD: string;
  labelX: number;
  labelY: number;
  startX: number;
  startY: number;
  endX: number;
  endY: number;
}

export const DEFAULT_CARD_DIMENSIONS: DiagramCardDimensions = {
  width: 260,
  headerHeight: 44,
  colsPaddingY: 6,
  rowHeight: 28,
};

export function computeCardHeight(
  columnCount: number,
  dims: DiagramCardDimensions = DEFAULT_CARD_DIMENSIONS
): number {
  return dims.headerHeight + dims.colsPaddingY * 2 + Math.max(0, columnCount) * dims.rowHeight;
}

export function getColumnCenterY(
  cardY: number,
  colIdx: number,
  dims: DiagramCardDimensions = DEFAULT_CARD_DIMENSIONS
): number {
  if (colIdx < 0) return cardY + dims.headerHeight / 2;
  return cardY + dims.headerHeight + dims.colsPaddingY + colIdx * dims.rowHeight + dims.rowHeight / 2;
}

/**
 * Compute initial grid layout with >= 200px horizontal gap (240px) and
 * >= 120px vertical gap (160px) below the tallest card in each row.
 */
export function computeGridPositions(
  entities: ConsolidatedEntity[],
  dims: DiagramCardDimensions = DEFAULT_CARD_DIMENSIONS,
  minHorizontalGap = 240,
  minVerticalGap = 160
): Record<string, { x: number; y: number }> {
  const result: Record<string, { x: number; y: number }> = {};
  if (entities.length === 0) return result;

  const horizontalGap = Math.max(200, minHorizontalGap);
  const verticalGap = Math.max(120, minVerticalGap);
  const cols = Math.max(1, Math.min(4, Math.ceil(Math.sqrt(entities.length))));
  const rowsCount = Math.ceil(entities.length / cols);

  const rowHeights: number[] = Array(rowsCount).fill(0);
  entities.forEach((ent, index) => {
    const r = Math.floor(index / cols);
    const h = computeCardHeight(ent.columns.length, dims);
    if (h > rowHeights[r]) rowHeights[r] = h;
  });

  const rowStartY: number[] = [80];
  for (let r = 1; r < rowsCount; r++) {
    rowStartY[r] = rowStartY[r - 1] + rowHeights[r - 1] + verticalGap;
  }

  entities.forEach((ent, index) => {
    const col = index % cols;
    const row = Math.floor(index / cols);
    result[ent.name] = {
      x: 80 + col * (dims.width + horizontalGap),
      y: rowStartY[row],
    };
  });

  return result;
}

// ─── Unique Schema Connection Resolution & FK/PK Orientation ──────

function statusRank(status: ConsolidatedRelationship['status']): number {
  if (status === 'confirmed') return 3;
  if (status === 'suggested') return 2;
  return 1;
}

function cleanBasisText(rel: ConsolidatedRelationship, fkEntity: string, fkCol: string, pkEntity: string, pkCol: string): string {
  const raw = (rel.reason || '').trim();
  if (!raw) {
    return `${fkEntity}.${fkCol} connects to ${pkEntity}.${pkCol}.`;
  }
  return raw;
}

function isEntityPkName(entityName: string, colName: string): boolean {
  const c = colName.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (c === 'id' || c === 'uuid' || c === 'guid') return true;
  const eWords = entityName
    .toLowerCase()
    .replace(/dataset|table|olist/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => (w.endsWith('s') && w.length > 3 ? w.slice(0, -1) : w));
  const eJoined = eWords.join('');
  return Boolean(eJoined) && (c === `${eJoined}id` || c === `${eJoined}code` || c === `${eJoined}number`);
}

function orientFkToPk(
  rel: ConsolidatedRelationship,
  srcEntity: ConsolidatedEntity,
  tgtEntity: ConsolidatedEntity
): { fkEntity: string; fkColumn: string; pkEntity: string; pkColumn: string } {
  const srcColName = rel.source_column || '';
  const tgtColName = rel.target_column || '';

  const srcCol = srcEntity.columns.find((c) => c.name.toLowerCase().trim() === srcColName.toLowerCase().trim());
  const tgtCol = tgtEntity.columns.find((c) => c.name.toLowerCase().trim() === tgtColName.toLowerCase().trim());

  const resolvedSrcCol = srcCol?.name || srcColName;
  const resolvedTgtCol = tgtCol?.name || tgtColName;

  const reason = (rel.reason || '').trim();

  // Check explicit "X.col references Y.col" phrasing -> X is FK, Y is PK
  const refMatch = reason.match(/([A-Za-z0-9_]+)\.([A-Za-z0-9_]+)\s+references\s+([A-Za-z0-9_]+)\.([A-Za-z0-9_]+)/i);
  if (refMatch) {
    const fkCandidate = refMatch[1].toLowerCase();
    const pkCandidate = refMatch[3].toLowerCase();
    if (fkCandidate === tgtEntity.name.toLowerCase() && pkCandidate === srcEntity.name.toLowerCase()) {
      return { fkEntity: tgtEntity.name, fkColumn: resolvedTgtCol, pkEntity: srcEntity.name, pkColumn: resolvedSrcCol };
    }
    if (fkCandidate === srcEntity.name.toLowerCase() && pkCandidate === tgtEntity.name.toLowerCase()) {
      return { fkEntity: srcEntity.name, fkColumn: resolvedSrcCol, pkEntity: tgtEntity.name, pkColumn: resolvedTgtCol };
    }
  }

  // Check explicit arrow phrasing "a.fk → b.pk" -> a is FK, b is PK
  const arrowMatch = reason.match(/([A-Za-z0-9_]+)\.([A-Za-z0-9_]+)\s*(?:→|->|➔)\s*([A-Za-z0-9_]+)\.([A-Za-z0-9_]+)/);
  if (arrowMatch) {
    const leftTbl = arrowMatch[1].toLowerCase().replace(/[^a-z0-9]/g, '');
    const srcNorm = srcEntity.name.toLowerCase().replace(/[^a-z0-9]/g, '');
    const tgtNorm = tgtEntity.name.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (leftTbl === tgtNorm && leftTbl !== srcNorm) {
      return { fkEntity: tgtEntity.name, fkColumn: resolvedTgtCol, pkEntity: srcEntity.name, pkColumn: resolvedSrcCol };
    }
    if (leftTbl === srcNorm && leftTbl !== tgtNorm) {
      return { fkEntity: srcEntity.name, fkColumn: resolvedSrcCol, pkEntity: tgtEntity.name, pkColumn: resolvedTgtCol };
    }
  }

  // Check schema PK/FK metadata flags
  const srcIsPk = Boolean(srcCol?.is_primary_key || srcEntity.primary_keys?.includes(resolvedSrcCol));
  const tgtIsPk = Boolean(tgtCol?.is_primary_key || tgtEntity.primary_keys?.includes(resolvedTgtCol));
  const srcIsFk = Boolean(srcCol?.is_foreign_key);
  const tgtIsFk = Boolean(tgtCol?.is_foreign_key);

  if ((srcIsPk && !tgtIsPk) || (tgtIsFk && !srcIsFk)) {
    return { fkEntity: tgtEntity.name, fkColumn: resolvedTgtCol, pkEntity: srcEntity.name, pkColumn: resolvedSrcCol };
  }
  if ((tgtIsPk && !srcIsPk) || (srcIsFk && !tgtIsFk)) {
    return { fkEntity: srcEntity.name, fkColumn: resolvedSrcCol, pkEntity: tgtEntity.name, pkColumn: resolvedTgtCol };
  }

  // Infer from column naming (e.g. Orders.order_id = PK, Order_Items.order_id = FK)
  const srcLooksPk = isEntityPkName(srcEntity.name, resolvedSrcCol);
  const tgtLooksPk = isEntityPkName(tgtEntity.name, resolvedTgtCol);
  if (srcLooksPk && !tgtLooksPk) {
    return { fkEntity: tgtEntity.name, fkColumn: resolvedTgtCol, pkEntity: srcEntity.name, pkColumn: resolvedSrcCol };
  }
  if (tgtLooksPk && !srcLooksPk) {
    return { fkEntity: srcEntity.name, fkColumn: resolvedSrcCol, pkEntity: tgtEntity.name, pkColumn: resolvedTgtCol };
  }

  return { fkEntity: srcEntity.name, fkColumn: resolvedSrcCol, pkEntity: tgtEntity.name, pkColumn: resolvedTgtCol };
}

/**
 * Resolves all unique schema connections without dropping, merging, or duplicating any pair.
 */
export function deduplicateSchemaConnections(
  entities: ConsolidatedEntity[],
  relationships: ConsolidatedRelationship[]
): {
  connections: ResolvedConnection[];
  totalInputCount: number;
  unresolvableCount: number;
} {
  const entityMap = new Map<string, ConsolidatedEntity>();
  for (const ent of entities) {
    entityMap.set(ent.name.toLowerCase().trim(), ent);
    if (ent.id) entityMap.set(ent.id.toLowerCase().trim(), ent);
  }

  const byPairKey = new Map<string, ResolvedConnection>();
  let unresolvableCount = 0;

  for (const rel of relationships) {
    const srcEnt = entityMap.get((rel.source_entity || '').toLowerCase().trim());
    const tgtEnt = entityMap.get((rel.target_entity || '').toLowerCase().trim());
    if (!srcEnt || !tgtEnt) {
      unresolvableCount += 1;
      continue;
    }

    const oriented = orientFkToPk(rel, srcEnt, tgtEnt);
    const fkEnd = `${oriented.fkEntity.toLowerCase()}::${oriented.fkColumn.toLowerCase()}`;
    const pkEnd = `${oriented.pkEntity.toLowerCase()}::${oriented.pkColumn.toLowerCase()}`;

    // Skip degenerate self-column link
    if (fkEnd === pkEnd) {
      unresolvableCount += 1;
      continue;
    }

    const pairKey = fkEnd <= pkEnd ? `${fkEnd}<->${pkEnd}` : `${pkEnd}<->${fkEnd}`;
    const existing = byPairKey.get(pairKey);

    const candidate: ResolvedConnection = {
      id: rel.id,
      fkEntity: oriented.fkEntity,
      fkColumn: oriented.fkColumn,
      pkEntity: oriented.pkEntity,
      pkColumn: oriented.pkColumn,
      status: rel.status,
      basis: cleanBasisText(rel, oriented.fkEntity, oriented.fkColumn, oriented.pkEntity, oriented.pkColumn),
      isMapped: rel.is_mapped_to_entities,
    };

    if (!existing || statusRank(candidate.status) > statusRank(existing.status)) {
      byPairKey.set(pairKey, candidate);
    }
  }

  return {
    connections: Array.from(byPairKey.values()),
    totalInputCount: relationships.length,
    unresolvableCount,
  };
}

// ─── Orthogonal Card-Avoiding Router with Lane Separation ─────────

type Side = 'left' | 'right';

interface PortPlacement {
  fkSide: Side;
  pkSide: Side;
  fkX: number;
  fkY: number;
  pkX: number;
  pkY: number;
  fkStub: number;
  pkStub: number;
}

const OBSTACLE_PAD = 14;
const PORT_STUB_BASE = 22;
const PORT_STUB_STEP = 8;
const LANE_SEPARATION = 7;

function dedupeSorted(values: number[], minDelta = 2): number[] {
  const sorted = [...values].sort((a, b) => a - b);
  const out: number[] = [];
  for (const v of sorted) {
    if (out.length === 0 || v - out[out.length - 1] >= minDelta) {
      out.push(v);
    }
  }
  return out;
}

function pointInsideAnyRect(x: number, y: number, rects: DiagramRect[], pad: number, ignoreIds?: Set<string>): boolean {
  for (const r of rects) {
    if (ignoreIds?.has(r.id)) continue;
    if (x > r.x - pad && x < r.x + r.width + pad && y > r.y - pad && y < r.y + r.height + pad) {
      return true;
    }
  }
  return false;
}

function segmentIntersectsRect(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  r: DiagramRect,
  pad: number
): boolean {
  const minX = Math.min(x1, x2);
  const maxX = Math.max(x1, x2);
  const minY = Math.min(y1, y2);
  const maxY = Math.max(y1, y2);
  const rx1 = r.x - pad;
  const ry1 = r.y - pad;
  const rx2 = r.x + r.width + pad;
  const ry2 = r.y + r.height + pad;

  if (Math.abs(y1 - y2) < 0.5) {
    // Horizontal segment
    return y1 > ry1 && y1 < ry2 && maxX > rx1 && minX < rx2;
  }
  // Vertical segment
  return x1 > rx1 && x1 < rx2 && maxY > ry1 && minY < ry2;
}

function buildRoundedSvgPath(points: Array<{ x: number; y: number }>, radius = 6): string {
  if (points.length === 0) return '';
  if (points.length === 1) return `M ${points[0].x} ${points[0].y}`;

  const parts: string[] = [`M ${points[0].x.toFixed(1)} ${points[0].y.toFixed(1)}`];

  for (let i = 1; i < points.length - 1; i++) {
    const prev = points[i - 1];
    const curr = points[i];
    const next = points[i + 1];

    const dx1 = curr.x - prev.x;
    const dy1 = curr.y - prev.y;
    const dx2 = next.x - curr.x;
    const dy2 = next.y - curr.y;

    const len1 = Math.hypot(dx1, dy1);
    const len2 = Math.hypot(dx2, dy2);

    if (len1 < 0.5 || len2 < 0.5) {
      parts.push(`L ${curr.x.toFixed(1)} ${curr.y.toFixed(1)}`);
      continue;
    }

    // Collinear check
    const cross = Math.abs((dx1 * dy2 - dy1 * dx2) / (len1 * len2));
    if (cross < 0.01) {
      parts.push(`L ${curr.x.toFixed(1)} ${curr.y.toFixed(1)}`);
      continue;
    }

    const r = Math.min(radius, len1 / 2, len2 / 2);
    const bx = curr.x - (dx1 / len1) * r;
    const by = curr.y - (dy1 / len1) * r;
    const ax = curr.x + (dx2 / len2) * r;
    const ay = curr.y + (dy2 / len2) * r;

    parts.push(`L ${bx.toFixed(1)} ${by.toFixed(1)}`);
    parts.push(`Q ${curr.x.toFixed(1)} ${curr.y.toFixed(1)} ${ax.toFixed(1)} ${ay.toFixed(1)}`);
  }

  const last = points[points.length - 1];
  parts.push(`L ${last.x.toFixed(1)} ${last.y.toFixed(1)}`);
  return parts.join(' ');
}

function simplifyOrthogonal(points: Array<{ x: number; y: number }>): Array<{ x: number; y: number }> {
  const deduped: Array<{ x: number; y: number }> = [];
  for (const p of points) {
    const last = deduped[deduped.length - 1];
    if (!last || Math.hypot(p.x - last.x, p.y - last.y) > 0.5) {
      deduped.push({ x: p.x, y: p.y });
    }
  }
  if (deduped.length <= 2) return deduped;

  const out: Array<{ x: number; y: number }> = [deduped[0]];
  for (let i = 1; i < deduped.length - 1; i++) {
    const a = out[out.length - 1];
    const b = deduped[i];
    const c = deduped[i + 1];
    const sameX = Math.abs(a.x - b.x) < 0.5 && Math.abs(b.x - c.x) < 0.5;
    const sameY = Math.abs(a.y - b.y) < 0.5 && Math.abs(b.y - c.y) < 0.5;
    if (!sameX && !sameY) {
      out.push(b);
    }
  }
  out.push(deduped[deduped.length - 1]);
  return out;
}

class MinHeap {
  private states: number[] = [];
  private scores: number[] = [];

  get size(): number {
    return this.states.length;
  }

  push(state: number, score: number): void {
    this.states.push(state);
    this.scores.push(score);
    let idx = this.states.length - 1;
    while (idx > 0) {
      const parent = (idx - 1) >> 1;
      if (this.scores[parent] <= this.scores[idx]) break;
      this.swap(idx, parent);
      idx = parent;
    }
  }

  pop(): number {
    const top = this.states[0];
    const lastState = this.states.pop()!;
    const lastScore = this.scores.pop()!;
    if (this.states.length > 0) {
      this.states[0] = lastState;
      this.scores[0] = lastScore;
      let idx = 0;
      const n = this.states.length;
      while (true) {
        const left = idx * 2 + 1;
        const right = left + 1;
        let smallest = idx;
        if (left < n && this.scores[left] < this.scores[smallest]) smallest = left;
        if (right < n && this.scores[right] < this.scores[smallest]) smallest = right;
        if (smallest === idx) break;
        this.swap(idx, smallest);
        idx = smallest;
      }
    }
    return top;
  }

  private swap(i: number, j: number): void {
    [this.states[i], this.states[j]] = [this.states[j], this.states[i]];
    [this.scores[i], this.scores[j]] = [this.scores[j], this.scores[i]];
  }
}

function choosePortSides(
  fkRect: DiagramRect,
  fkY: number,
  pkRect: DiagramRect,
  pkY: number,
  allRects: DiagramRect[]
): { fkSide: Side; pkSide: Side } {
  if (fkRect.id === pkRect.id) {
    return { fkSide: 'right', pkSide: 'right' };
  }

  const fkRightClear = !pointInsideAnyRect(fkRect.x + fkRect.width + PORT_STUB_BASE, fkY, allRects, 4);
  const fkLeftClear = !pointInsideAnyRect(fkRect.x - PORT_STUB_BASE, fkY, allRects, 4);
  const pkRightClear = !pointInsideAnyRect(pkRect.x + pkRect.width + PORT_STUB_BASE, pkY, allRects, 4);
  const pkLeftClear = !pointInsideAnyRect(pkRect.x - PORT_STUB_BASE, pkY, allRects, 4);

  const candidates: Array<{ fkSide: Side; pkSide: Side; score: number }> = [];
  for (const fkSide of ['left', 'right'] as Side[]) {
    for (const pkSide of ['left', 'right'] as Side[]) {
      const fx = fkSide === 'left' ? fkRect.x : fkRect.x + fkRect.width;
      const px = pkSide === 'left' ? pkRect.x : pkRect.x + pkRect.width;
      const fClear = fkSide === 'left' ? fkLeftClear : fkRightClear;
      const pClear = pkSide === 'left' ? pkLeftClear : pkRightClear;

      let penalty = 0;
      if (!fClear) penalty += 2000;
      if (!pClear) penalty += 2000;

      // Prefer facing sides when cards don't overlap horizontally
      const fkIsLeft = fkRect.x + fkRect.width + OBSTACLE_PAD < pkRect.x - OBSTACLE_PAD;
      const fkIsRight = fkRect.x - OBSTACLE_PAD > pkRect.x + pkRect.width + OBSTACLE_PAD;
      if (fkIsLeft && fkSide === 'left') penalty += 140;
      if (fkIsLeft && pkSide === 'right') penalty += 140;
      if (fkIsRight && fkSide === 'right') penalty += 140;
      if (fkIsRight && pkSide === 'left') penalty += 140;

      const dist = Math.abs(px - fx) + Math.abs(pkY - fkY) * 0.25;
      candidates.push({ fkSide, pkSide, score: dist + penalty });
    }
  }

  candidates.sort((a, b) => a.score - b.score);
  return { fkSide: candidates[0].fkSide, pkSide: candidates[0].pkSide };
}

function pickStubDistance(
  card: DiagramRect,
  side: Side,
  y: number,
  slotIdx: number,
  allRects: DiagramRect[]
): number {
  const desired = PORT_STUB_BASE + (slotIdx % 5) * PORT_STUB_STEP;
  const ignore = new Set([card.id]);
  const probe = (stub: number) => {
    const ax = side === 'left' ? card.x - stub : card.x + card.width + stub;
    return !pointInsideAnyRect(ax, y, allRects, 4, ignore);
  };
  if (probe(desired)) return desired;
  for (let d = PORT_STUB_BASE; d >= 8; d -= 4) {
    if (probe(d)) return d;
  }
  return desired;
}

/**
 * Separates interior horizontal and vertical segments that overlap on the exact same
 * track coordinate, keeping shifted segments safely outside all card bounds.
 */
function separateCoincidentSegments(
  rawPaths: Array<{ id: string; points: Array<{ x: number; y: number }> }>,
  rects: DiagramRect[]
): void {
  interface SegRef {
    pathIdx: number;
    segIdx: number;
    coord: number;
    minSpan: number;
    maxSpan: number;
  }

  const separateAxis = (axis: 'h' | 'v') => {
    const groups = new Map<number, SegRef[]>();

    rawPaths.forEach((entry, pathIdx) => {
      const pts = entry.points;
      // Skip first stub (segIdx === 0) and final stub (segIdx === pts.length - 2) so port Y/edges stay exact
      for (let segIdx = 1; segIdx < pts.length - 2; segIdx++) {
        const a = pts[segIdx];
        const b = pts[segIdx + 1];
        const isV = Math.abs(a.x - b.x) < 0.5 && Math.abs(a.y - b.y) > 0.5;
        const isH = Math.abs(a.y - b.y) < 0.5 && Math.abs(a.x - b.x) > 0.5;
        if (axis === 'v' && !isV) continue;
        if (axis === 'h' && !isH) continue;

        const coord = Math.round((axis === 'v' ? a.x : a.y) * 2) / 2;
        const minSpan = axis === 'v' ? Math.min(a.y, b.y) : Math.min(a.x, b.x);
        const maxSpan = axis === 'v' ? Math.max(a.y, b.y) : Math.max(a.x, b.x);
        const list = groups.get(coord) || [];
        list.push({ pathIdx, segIdx, coord, minSpan, maxSpan });
        groups.set(coord, list);
      }
    });

    for (const [baseCoord, segs] of groups.entries()) {
      if (segs.length <= 1) continue;

      // Sort by start span for greedy interval lane assignment
      segs.sort((a, b) => a.minSpan - b.minSpan || a.maxSpan - b.maxSpan);
      const laneEnd: number[] = [];
      const assignedLane: number[] = [];

      for (const s of segs) {
        let chosen = -1;
        for (let l = 0; l < laneEnd.length; l++) {
          if (laneEnd[l] < s.minSpan - 2) {
            chosen = l;
            laneEnd[l] = s.maxSpan;
            break;
          }
        }
        if (chosen < 0) {
          chosen = laneEnd.length;
          laneEnd.push(s.maxSpan);
        }
        assignedLane.push(chosen);
      }

      const laneCount = laneEnd.length;
      if (laneCount <= 1) continue;

      segs.forEach((s, idx) => {
        const lane = assignedLane[idx];
        const desiredOffset = (lane - (laneCount - 1) / 2) * LANE_SEPARATION;
        if (Math.abs(desiredOffset) < 0.5) return;

        // Compute safe bounds along this span so we don't push into any card
        let minAllowed = -Infinity;
        let maxAllowed = Infinity;
        for (const r of rects) {
          if (axis === 'v') {
            if (s.maxSpan > r.y - 4 && s.minSpan < r.y + r.height + 4) {
              if (r.x + r.width <= baseCoord + 0.5) {
                minAllowed = Math.max(minAllowed, r.x + r.width + 6);
              } else if (r.x >= baseCoord - 0.5) {
                maxAllowed = Math.min(maxAllowed, r.x - 6);
              }
            }
          } else {
            if (s.maxSpan > r.x - 4 && s.minSpan < r.x + r.width + 4) {
              if (r.y + r.height <= baseCoord + 0.5) {
                minAllowed = Math.max(minAllowed, r.y + r.height + 6);
              } else if (r.y >= baseCoord - 0.5) {
                maxAllowed = Math.min(maxAllowed, r.y - 6);
              }
            }
          }
        }

        const shifted = Math.min(maxAllowed, Math.max(minAllowed, baseCoord + desiredOffset));
        const pts = rawPaths[s.pathIdx].points;
        if (axis === 'v') {
          pts[s.segIdx].x = shifted;
          pts[s.segIdx + 1].x = shifted;
        } else {
          pts[s.segIdx].y = shifted;
          pts[s.segIdx + 1].y = shifted;
        }
      });
    }
  };

  separateAxis('v');
  separateAxis('h');
}

function polylineMidpoint(points: Array<{ x: number; y: number }>): { x: number; y: number } {
  if (points.length === 0) return { x: 0, y: 0 };
  if (points.length === 1) return points[0];

  let totalLen = 0;
  const segLens: number[] = [];
  for (let i = 0; i < points.length - 1; i++) {
    const len = Math.hypot(points[i + 1].x - points[i].x, points[i + 1].y - points[i].y);
    segLens.push(len);
    totalLen += len;
  }
  if (totalLen < 1) return points[0];

  let target = totalLen / 2;
  for (let i = 0; i < segLens.length; i++) {
    if (target <= segLens[i] || i === segLens.length - 1) {
      const ratio = segLens[i] > 0 ? target / segLens[i] : 0;
      return {
        x: points[i].x + (points[i + 1].x - points[i].x) * ratio,
        y: points[i].y + (points[i + 1].y - points[i].y) * ratio,
      };
    }
    target -= segLens[i];
  }
  return points[Math.floor(points.length / 2)];
}

export function routeDiagramEdges(
  connections: ResolvedConnection[],
  entities: ConsolidatedEntity[],
  nodePositions: Record<string, { x: number; y: number; width: number; height: number }>,
  dims: DiagramCardDimensions = DEFAULT_CARD_DIMENSIONS
): Record<string, RoutedEdgePath> {
  const routed: Record<string, RoutedEdgePath> = {};
  if (connections.length === 0) return routed;

  const rects: DiagramRect[] = [];
  const entityByName = new Map<string, ConsolidatedEntity>();
  for (const ent of entities) {
    entityByName.set(ent.name, ent);
    const p = nodePositions[ent.name];
    if (p) {
      rects.push({ id: ent.name, x: p.x, y: p.y, width: p.width, height: p.height });
    }
  }

  // 1. Determine port placement per connection & spread multi-edges hitting the same column row
  const portSides = new Map<string, { fkSide: Side; pkSide: Side; fkBaseY: number; pkBaseY: number }>();
  const portGroups = new Map<string, string[]>();

  for (const conn of connections) {
    const fkRect = nodePositions[conn.fkEntity];
    const pkRect = nodePositions[conn.pkEntity];
    if (!fkRect || !pkRect) continue;

    const fkEnt = entityByName.get(conn.fkEntity);
    const pkEnt = entityByName.get(conn.pkEntity);
    const fkColIdx = fkEnt?.columns.findIndex((c) => c.name.toLowerCase().trim() === conn.fkColumn.toLowerCase().trim()) ?? -1;
    const pkColIdx = pkEnt?.columns.findIndex((c) => c.name.toLowerCase().trim() === conn.pkColumn.toLowerCase().trim()) ?? -1;

    const fkBaseY = getColumnCenterY(fkRect.y, fkColIdx, dims);
    const pkBaseY = getColumnCenterY(pkRect.y, pkColIdx, dims);

    const { fkSide, pkSide } = choosePortSides(
      { id: conn.fkEntity, ...fkRect },
      fkBaseY,
      { id: conn.pkEntity, ...pkRect },
      pkBaseY,
      rects
    );

    portSides.set(conn.id, { fkSide, pkSide, fkBaseY, pkBaseY });

    const fkGroupKey = `${conn.fkEntity}::${fkColIdx}::${fkSide}`;
    const pkGroupKey = `${conn.pkEntity}::${pkColIdx}::${pkSide}`;
    portGroups.set(fkGroupKey, [...(portGroups.get(fkGroupKey) || []), `fk:${conn.id}`]);
    portGroups.set(pkGroupKey, [...(portGroups.get(pkGroupKey) || []), `pk:${conn.id}`]);
  }

  // Compute exact (portX, portY, stub) per connection end
  const placements = new Map<string, PortPlacement>();
  const slotMap = new Map<string, { idx: number; total: number }>();
  for (const entries of portGroups.values()) {
    entries.forEach((tag, idx) => {
      slotMap.set(tag, { idx, total: entries.length });
    });
  }

  for (const conn of connections) {
    const info = portSides.get(conn.id);
    const fkPos = nodePositions[conn.fkEntity];
    const pkPos = nodePositions[conn.pkEntity];
    if (!info || !fkPos || !pkPos) continue;

    const fkSlot = slotMap.get(`fk:${conn.id}`) || { idx: 0, total: 1 };
    const pkSlot = slotMap.get(`pk:${conn.id}`) || { idx: 0, total: 1 };

    const fkSpread = fkSlot.total > 1 ? Math.min(18, fkSlot.total * 4) : 0;
    const pkSpread = pkSlot.total > 1 ? Math.min(18, pkSlot.total * 4) : 0;
    const fkOffsetY = fkSlot.total > 1 ? ((fkSlot.idx / (fkSlot.total - 1)) - 0.5) * fkSpread : 0;
    const pkOffsetY = pkSlot.total > 1 ? ((pkSlot.idx / (pkSlot.total - 1)) - 0.5) * pkSpread : 0;

    const fkY = Math.round((info.fkBaseY + fkOffsetY) * 2) / 2;
    const pkY = Math.round((info.pkBaseY + pkOffsetY) * 2) / 2;

    const fkX = info.fkSide === 'left' ? fkPos.x : fkPos.x + fkPos.width;
    const pkX = info.pkSide === 'left' ? pkPos.x : pkPos.x + pkPos.width;

    const fkStub = pickStubDistance({ id: conn.fkEntity, ...fkPos }, info.fkSide, fkY, fkSlot.idx, rects);
    const pkStub = pickStubDistance({ id: conn.pkEntity, ...pkPos }, info.pkSide, pkY, pkSlot.idx, rects);

    placements.set(conn.id, {
      fkSide: info.fkSide,
      pkSide: info.pkSide,
      fkX,
      fkY,
      pkX,
      pkY,
      fkStub,
      pkStub,
    });
  }

  // 2. Build orthogonal routing grid (card obstacle boundaries + corridor mid/lane tracks + ports)
  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity;
  for (const r of rects) {
    minX = Math.min(minX, r.x);
    minY = Math.min(minY, r.y);
    maxX = Math.max(maxX, r.x + r.width);
    maxY = Math.max(maxY, r.y + r.height);
  }

  const rawXs: number[] = [minX - 60, minX - 32, maxX + 32, maxX + 60];
  const rawYs: number[] = [minY - 60, minY - 32, maxY + 32, maxY + 60];

  for (const r of rects) {
    rawXs.push(r.x - OBSTACLE_PAD, r.x + r.width + OBSTACLE_PAD);
    rawYs.push(r.y - OBSTACLE_PAD, r.y + r.height + OBSTACLE_PAD);
  }

  // Add multiple interior tracks inside horizontal & vertical gaps between cards
  const xEdges = dedupeSorted(rects.flatMap((r) => [r.x, r.x + r.width]), 20);
  for (let i = 0; i < xEdges.length - 1; i++) {
    const gap = xEdges[i + 1] - xEdges[i];
    if (gap > OBSTACLE_PAD * 3) {
      const lanes = Math.min(5, Math.floor(gap / 40));
      for (let l = 1; l <= lanes; l++) {
        rawXs.push(xEdges[i] + (gap * l) / (lanes + 1));
      }
    }
  }
  const yEdges = dedupeSorted(rects.flatMap((r) => [r.y, r.y + r.height]), 20);
  for (let i = 0; i < yEdges.length - 1; i++) {
    const gap = yEdges[i + 1] - yEdges[i];
    if (gap > OBSTACLE_PAD * 3) {
      const lanes = Math.min(4, Math.floor(gap / 36));
      for (let l = 1; l <= lanes; l++) {
        rawYs.push(yEdges[i] + (gap * l) / (lanes + 1));
      }
    }
  }

  // Include all port Ys and anchor Xs
  for (const p of placements.values()) {
    const startAnchorX = p.fkSide === 'left' ? p.fkX - p.fkStub : p.fkX + p.fkStub;
    const endAnchorX = p.pkSide === 'left' ? p.pkX - p.pkStub : p.pkX + p.pkStub;
    rawXs.push(startAnchorX, endAnchorX);
    rawYs.push(p.fkY, p.pkY);
  }

  const xs = dedupeSorted(rawXs, 0.5);
  const ys = dedupeSorted(rawYs, 0.5);
  const W = xs.length;
  const H = ys.length;

  const nearestIdx = (arr: number[], target: number): number => {
    let best = 0;
    let bestDiff = Infinity;
    for (let i = 0; i < arr.length; i++) {
      const d = Math.abs(arr[i] - target);
      if (d < bestDiff) {
        bestDiff = d;
        best = i;
      }
    }
    return best;
  };

  // Precompute obstacle blocking for grid horizontal & vertical steps (strictly padded)
  const blockedH = new Uint8Array(W * H);
  const blockedV = new Uint8Array(W * H);

  for (let iy = 0; iy < H; iy++) {
    const y = ys[iy];
    for (let ix = 0; ix < W - 1; ix++) {
      const x1 = xs[ix];
      const x2 = xs[ix + 1];
      for (const r of rects) {
        if (segmentIntersectsRect(x1, y, x2, y, r, OBSTACLE_PAD - 1)) {
          blockedH[iy * W + ix] = 1;
          break;
        }
      }
    }
  }
  for (let ix = 0; ix < W; ix++) {
    const x = xs[ix];
    for (let iy = 0; iy < H - 1; iy++) {
      const y1 = ys[iy];
      const y2 = ys[iy + 1];
      for (const r of rects) {
        if (segmentIntersectsRect(x, y1, x, y2, r, OBSTACLE_PAD - 1)) {
          blockedV[iy * W + ix] = 1;
          break;
        }
      }
    }
  }

  // Track edge usage so A* spreads routes onto parallel corridor lanes instead of stacking
  const edgeUseH = new Uint16Array(W * H);
  const edgeUseV = new Uint16Array(W * H);

  const runAStar = (
    sx: number,
    sy: number,
    gx: number,
    gy: number,
    allowFallbackObstacleCrossing: boolean
  ): Array<{ x: number; y: number }> | null => {
    const totalStates = W * H * 2;
    const dist = new Float64Array(totalStates);
    dist.fill(Infinity);
    const parent = new Int32Array(totalStates);
    parent.fill(-1);
    const closed = new Uint8Array(totalStates);

    const heap = new MinHeap();
    const startH = Math.abs(xs[gx] - xs[sx]) + Math.abs(ys[gy] - ys[sy]);

    for (const dir of [0, 1]) {
      const st = (sy * W + sx) * 2 + dir;
      dist[st] = 0;
      heap.push(st, startH);
    }

    let goalState = -1;

    while (heap.size > 0) {
      const u = heap.pop();
      if (closed[u]) continue;
      closed[u] = 1;

      const uDir = u & 1;
      const uCell = u >> 1;
      const ux = uCell % W;
      const uy = (uCell - ux) / W;

      if (ux === gx && uy === gy) {
        goalState = u;
        break;
      }

      const baseDist = dist[u];

      // 4 orthogonal neighbors: 0=right, 1=left, 2=down, 3=up
      const neighbors: Array<[number, number, number, number]> = [
        [ux + 1, uy, 0, uy * W + ux],
        [ux - 1, uy, 0, uy * W + (ux - 1)],
        [ux, uy + 1, 1, uy * W + ux],
        [ux, uy - 1, 1, (uy - 1) * W + ux],
      ];

      for (const [nx, ny, nDir, edgeIdx] of neighbors) {
        if (nx < 0 || nx >= W || ny < 0 || ny >= H) continue;
        const isBlocked = nDir === 0 ? blockedH[edgeIdx] : blockedV[edgeIdx];
        if (isBlocked && !allowFallbackObstacleCrossing) continue;

        const stepLen = nDir === 0 ? Math.abs(xs[nx] - xs[ux]) : Math.abs(ys[ny] - ys[uy]);
        const turnPenalty = uDir !== nDir ? 36 : 0;
        const reuseCount = nDir === 0 ? edgeUseH[edgeIdx] : edgeUseV[edgeIdx];
        const congestionPenalty = reuseCount * 120;
        const obstaclePenalty = isBlocked ? 50000 : 0;

        const nextCost = baseDist + stepLen + turnPenalty + congestionPenalty + obstaclePenalty;
        const v = (ny * W + nx) * 2 + nDir;

        if (nextCost < dist[v]) {
          dist[v] = nextCost;
          parent[v] = u;
          const h = Math.abs(xs[gx] - xs[nx]) + Math.abs(ys[gy] - ys[ny]);
          heap.push(v, nextCost + h);
        }
      }
    }

    if (goalState < 0) return null;

    const reversedCells: Array<{ ix: number; iy: number }> = [];
    let cur = goalState;
    while (cur >= 0) {
      const cell = cur >> 1;
      const ix = cell % W;
      const iy = (cell - ix) / W;
      reversedCells.push({ ix, iy });
      cur = parent[cur];
    }
    reversedCells.reverse();

    // Mark edge usage along chosen grid segments
    for (let i = 0; i < reversedCells.length - 1; i++) {
      const a = reversedCells[i];
      const b = reversedCells[i + 1];
      if (a.iy === b.iy) {
        const edgeIx = Math.min(a.ix, b.ix);
        edgeUseH[a.iy * W + edgeIx] += 1;
      } else if (a.ix === b.ix) {
        const edgeIy = Math.min(a.iy, b.iy);
        edgeUseV[edgeIy * W + a.ix] += 1;
      }
    }

    return reversedCells.map((c) => ({ x: xs[c.ix], y: ys[c.iy] }));
  };

  // Sort shorter connections first so short local links claim direct routes cleanly
  const ordered = [...connections].sort((a, b) => {
    const pa = placements.get(a.id);
    const pb = placements.get(b.id);
    if (!pa || !pb) return 0;
    const da = Math.abs(pa.pkX - pa.fkX) + Math.abs(pa.pkY - pa.fkY);
    const db = Math.abs(pb.pkX - pb.fkX) + Math.abs(pb.pkY - pb.fkY);
    return da - db;
  });

  const rawPaths: Array<{ id: string; points: Array<{ x: number; y: number }>; p: PortPlacement }> = [];

  for (const conn of ordered) {
    const p = placements.get(conn.id);
    if (!p) continue;

    // Self-referential edge: loop cleanly around the card side
    if (conn.fkEntity === conn.pkEntity) {
      const loopX = p.fkSide === 'left'
        ? p.fkX - Math.max(p.fkStub, p.pkStub) - 18
        : p.fkX + Math.max(p.fkStub, p.pkStub) + 18;
      const loopPts = simplifyOrthogonal([
        { x: p.fkX, y: p.fkY },
        { x: loopX, y: p.fkY },
        { x: loopX, y: p.pkY },
        { x: p.pkX, y: p.pkY },
      ]);
      rawPaths.push({ id: conn.id, points: loopPts, p });
      continue;
    }

    const startAnchorX = p.fkSide === 'left' ? p.fkX - p.fkStub : p.fkX + p.fkStub;
    const endAnchorX = p.pkSide === 'left' ? p.pkX - p.pkStub : p.pkX + p.pkStub;

    const sx = nearestIdx(xs, startAnchorX);
    const sy = nearestIdx(ys, p.fkY);
    const gx = nearestIdx(xs, endAnchorX);
    const gy = nearestIdx(ys, p.pkY);

    let gridPts = runAStar(sx, sy, gx, gy, false);
    if (!gridPts) {
      gridPts = runAStar(sx, sy, gx, gy, true);
    }

    const fullPts = simplifyOrthogonal([
      { x: p.fkX, y: p.fkY },
      { x: startAnchorX, y: p.fkY },
      ...(gridPts || [{ x: startAnchorX, y: p.pkY }]),
      { x: endAnchorX, y: p.pkY },
      { x: p.pkX, y: p.pkY },
    ]);

    rawPaths.push({ id: conn.id, points: fullPts, p });
  }

  // 3. Separate any remaining coincident vertical or horizontal corridor segments
  separateCoincidentSegments(rawPaths, rects);

  for (const item of rawPaths) {
    const finalPts = simplifyOrthogonal(item.points);
    const pathD = buildRoundedSvgPath(finalPts, 6);
    const mid = polylineMidpoint(finalPts);
    routed[item.id] = {
      id: item.id,
      points: finalPts,
      pathD,
      labelX: mid.x,
      labelY: mid.y,
      startX: item.p.fkX,
      startY: item.p.fkY,
      endX: item.p.pkX,
      endY: item.p.pkY,
    };
  }

  return routed;
}

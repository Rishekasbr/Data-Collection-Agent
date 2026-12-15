import { useState, useRef, useMemo, useEffect } from 'react';
import type { ConsolidatedEntity, ConsolidatedRelationship } from '../types/schema';
import { getRelationshipDisplayLabel, LINK_STATUS_LABELS } from '../utils/schemaExplorerHelpers';
import {
  DEFAULT_CARD_DIMENSIONS,
  computeCardHeight,
  computeGridPositions,
  deduplicateSchemaConnections,
  routeDiagramEdges,
  type ResolvedConnection,
} from '../utils/erDiagramRouter';
import {
  IconDatabase,
  IconKey,
  IconZoomIn,
  IconZoomOut,
  IconReset,
  IconMaximize,
  IconInfo,
  IconSearch,
  IconX,
} from './Icons';

interface SchemaDiagramProps {
  entities: ConsolidatedEntity[];
  relationships: ConsolidatedRelationship[];
  selectedEntityName: string | null;
  selectedColumnName: string | null;
  focusedEntityName?: string | null;
  showConnectionsList?: boolean;
  onSelectEntity: (entityName: string) => void;
  onSelectColumn: (entityName: string, columnName: string) => void;
}

interface NodePosition {
  x: number;
  y: number;
  width: number;
  height: number;
}

const LAYOUT_STORAGE_PREFIX = 'er-diagram-layout-v1:';

function readSavedPositions(storageKey: string, entities: ConsolidatedEntity[]): Record<string, { x: number; y: number }> {
  if (!storageKey || typeof window === 'undefined' || !window.localStorage) return {};
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const validNames = new Set(entities.map((e) => e.name));
    const clean: Record<string, { x: number; y: number }> = {};
    for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
      if (!validNames.has(key) || !val || typeof val !== 'object') continue;
      const pt = val as Record<string, unknown>;
      if (typeof pt.x === 'number' && Number.isFinite(pt.x) && typeof pt.y === 'number' && Number.isFinite(pt.y)) {
        clean[key] = { x: Math.round(pt.x), y: Math.round(pt.y) };
      }
    }
    return clean;
  } catch {
    return {};
  }
}

function writeSavedPositions(storageKey: string, positions: Record<string, { x: number; y: number }>) {
  if (!storageKey || typeof window === 'undefined' || !window.localStorage) return;
  try {
    if (Object.keys(positions).length === 0) {
      window.localStorage.removeItem(storageKey);
    } else {
      window.localStorage.setItem(storageKey, JSON.stringify(positions));
    }
  } catch {
    // Ignore storage quota errors
  }
}

function statusPillClass(status: ResolvedConnection['status']): string {
  if (status === 'confirmed') return 'rel-label-pill rel-label-pill--confirmed';
  if (status === 'suggested') return 'rel-label-pill rel-label-pill--suggested';
  return 'rel-label-pill rel-label-pill--uncertain';
}

export function SchemaDiagram({
  entities,
  relationships,
  selectedEntityName,
  selectedColumnName,
  focusedEntityName,
  showConnectionsList = false,
  onSelectEntity,
  onSelectColumn,
}: SchemaDiagramProps) {
  const containerRef = useRef<HTMLDivElement>(null);

  const layoutStorageKey = useMemo(() => {
    if (entities.length === 0) return '';
    return `${LAYOUT_STORAGE_PREFIX}${entities.map((e) => e.name).sort().join('|')}`;
  }, [entities]);

  // Pan & Zoom state
  const [zoom, setZoom] = useState(0.75);
  const [pan, setPan] = useState({ x: 32, y: 32 });
  const [isPanning, setIsPanning] = useState(false);
  const panStartRef = useRef({ x: 0, y: 0 });
  const didPanMoveRef = useRef(false);

  // Saved user-dragged node positions: map entity name -> { x, y } (unclamped: negative coords supported)
  const [draggedPositions, setDraggedPositions] = useState<Record<string, { x: number; y: number }>>(() =>
    readSavedPositions(layoutStorageKey, entities)
  );
  const draggedPositionsRef = useRef(draggedPositions);
  draggedPositionsRef.current = draggedPositions;

  const [draggingEntity, setDraggingEntity] = useState<string | null>(null);
  const dragOffsetRef = useRef({ x: 0, y: 0 });
  const panRef = useRef(pan);
  panRef.current = pan;
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;

  // Reload saved positions whenever schema changes
  useEffect(() => {
    setDraggedPositions(readSavedPositions(layoutStorageKey, entities));
    setSelectedRelId(null);
    setHoveredRelId(null);
  }, [layoutStorageKey, entities]);

  // Hovered & clicked connection state (replaces always-visible pills)
  const [hoveredRelId, setHoveredRelId] = useState<string | null>(null);
  const [selectedRelId, setSelectedRelId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [connSearchQuery, setConnSearchQuery] = useState('');

  // ─── Computed Default Grid (>= 200px H gap, >= 120px V gap) ───
  const defaultGridPositions = useMemo(
    () => computeGridPositions(entities, DEFAULT_CARD_DIMENSIONS, 240, 160),
    [entities]
  );

  const nodePositions = useMemo(() => {
    const positions: Record<string, NodePosition> = {};
    entities.forEach((ent) => {
      const base = defaultGridPositions[ent.name] || { x: 80, y: 80 };
      const saved = draggedPositions[ent.name];
      positions[ent.name] = {
        x: saved ? saved.x : base.x,
        y: saved ? saved.y : base.y,
        width: DEFAULT_CARD_DIMENSIONS.width,
        height: computeCardHeight(ent.columns.length, DEFAULT_CARD_DIMENSIONS),
      };
    });
    return positions;
  }, [entities, defaultGridPositions, draggedPositions]);

  // ─── Unique Schema Connections (never merged, hidden, or duplicated) ───
  const { connections, unresolvableCount } = useMemo(
    () => deduplicateSchemaConnections(entities, relationships),
    [entities, relationships]
  );

  // ─── Obstacle-Avoiding Orthogonal Routing ─────────────────────
  const routedEdges = useMemo(
    () => routeDiagramEdges(connections, entities, nodePositions, DEFAULT_CARD_DIMENSIONS),
    [connections, entities, nodePositions]
  );

  const drawnConnections = useMemo(
    () => connections.filter((conn) => Boolean(routedEdges[conn.id])),
    [connections, routedEdges]
  );

  // Dynamic SVG bounds covering negative and positive coordinates
  const svgBounds = useMemo(() => {
    let minX = 0;
    let minY = 0;
    let maxX = 1600;
    let maxY = 1200;

    for (const pos of Object.values(nodePositions)) {
      minX = Math.min(minX, pos.x);
      minY = Math.min(minY, pos.y);
      maxX = Math.max(maxX, pos.x + pos.width);
      maxY = Math.max(maxY, pos.y + pos.height);
    }
    for (const edge of Object.values(routedEdges)) {
      for (const pt of edge.points) {
        minX = Math.min(minX, pt.x);
        minY = Math.min(minY, pt.y);
        maxX = Math.max(maxX, pt.x);
        maxY = Math.max(maxY, pt.y);
      }
    }

    const pad = 240;
    const boundedMinX = Math.floor(minX - pad);
    const boundedMinY = Math.floor(minY - pad);
    return {
      minX: boundedMinX,
      minY: boundedMinY,
      width: Math.ceil(maxX + pad - boundedMinX),
      height: Math.ceil(maxY + pad - boundedMinY),
    };
  }, [nodePositions, routedEdges]);

  const activeRelId = hoveredRelId ?? selectedRelId;
  const activeConnection = useMemo(
    () => (activeRelId ? connections.find((c) => c.id === activeRelId) || null : null),
    [activeRelId, connections]
  );

  // Order edges so active hovered/clicked line draws cleanly on top
  const orderedConnections = useMemo(() => {
    if (!activeRelId) return drawnConnections;
    const normal: ResolvedConnection[] = [];
    const highlighted: ResolvedConnection[] = [];
    for (const c of drawnConnections) {
      if (c.id === activeRelId) highlighted.push(c);
      else normal.push(c);
    }
    return [...normal, ...highlighted];
  }, [drawnConnections, activeRelId]);

  // ─── Panning & Dragging Handlers (window-bound, supports any direction) ──
  const handleCanvasMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest('.schema-table-node, .schema-rel-hit, .diagram-rel-popover, button, input, a')) {
      return;
    }
    didPanMoveRef.current = false;
    setIsPanning(true);
    panStartRef.current = { x: e.clientX - panRef.current.x, y: e.clientY - panRef.current.y };
  };

  const handleNodeHeaderMouseDown = (e: React.MouseEvent, entityName: string) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    const pos = nodePositions[entityName];
    if (!pos) return;

    setDraggingEntity(entityName);
    const clickXInCanvas = (e.clientX - panRef.current.x) / zoomRef.current;
    const clickYInCanvas = (e.clientY - panRef.current.y) / zoomRef.current;
    dragOffsetRef.current = {
      x: clickXInCanvas - pos.x,
      y: clickYInCanvas - pos.y,
    };
    onSelectEntity(entityName);
  };

  useEffect(() => {
    if (!isPanning && !draggingEntity) return;

    const handleWindowMouseMove = (e: MouseEvent) => {
      if (isPanning) {
        didPanMoveRef.current = true;
        setPan({
          x: e.clientX - panStartRef.current.x,
          y: e.clientY - panStartRef.current.y,
        });
      } else if (draggingEntity) {
        const newX = (e.clientX - panRef.current.x) / zoomRef.current - dragOffsetRef.current.x;
        const newY = (e.clientY - panRef.current.y) / zoomRef.current - dragOffsetRef.current.y;
        setDraggedPositions((prev) => ({
          ...prev,
          [draggingEntity]: {
            x: Math.round(newX),
            y: Math.round(newY),
          },
        }));
      }
    };

    const handleWindowMouseUp = () => {
      if (isPanning && !didPanMoveRef.current) {
        setSelectedRelId(null);
      }
      if (draggingEntity) {
        writeSavedPositions(layoutStorageKey, draggedPositionsRef.current);
      }
      setIsPanning(false);
      setDraggingEntity(null);
    };

    window.addEventListener('mousemove', handleWindowMouseMove);
    window.addEventListener('mouseup', handleWindowMouseUp);
    return () => {
      window.removeEventListener('mousemove', handleWindowMouseMove);
      window.removeEventListener('mouseup', handleWindowMouseUp);
    };
  }, [isPanning, draggingEntity, layoutStorageKey]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const onNativeWheel = (e: WheelEvent) => {
      // Non-passive listener blocks page scroll & browser zoom while pointer is inside canvas
      e.preventDefault();
      e.stopPropagation();

      if (e.ctrlKey || e.metaKey) {
        const zoomDelta = e.deltaY < 0 ? 0.08 : -0.08;
        setZoom((z) => Math.min(2.0, Math.max(0.25, Number((z + zoomDelta).toFixed(2)))));
      } else {
        setPan((p) => ({
          x: p.x - e.deltaX,
          y: p.y - e.deltaY,
        }));
      }
    };

    el.addEventListener('wheel', onNativeWheel, { passive: false });
    return () => {
      el.removeEventListener('wheel', onNativeWheel);
    };
  }, []);

  // ─── Zoom & Layout Controls ────────────────────────────────────
  const handleZoomIn = () => setZoom((z) => Math.min(2.0, Number((z + 0.12).toFixed(2))));
  const handleZoomOut = () => setZoom((z) => Math.max(0.25, Number((z - 0.12).toFixed(2))));
  const handleResetZoom = () => {
    setZoom(0.75);
    setPan({ x: 32, y: 32 });
  };

  const handleResetLayout = () => {
    setDraggedPositions({});
    writeSavedPositions(layoutStorageKey, {});
    setZoom(0.75);
    setPan({ x: 32, y: 32 });
  };

  const handleFitToView = () => {
    const keys = Object.keys(nodePositions);
    if (keys.length === 0 || !containerRef.current) return;

    let minX = Infinity,
      minY = Infinity,
      maxX = -Infinity,
      maxY = -Infinity;

    keys.forEach((k) => {
      const p = nodePositions[k];
      minX = Math.min(minX, p.x);
      minY = Math.min(minY, p.y);
      maxX = Math.max(maxX, p.x + p.width);
      maxY = Math.max(maxY, p.y + p.height);
    });

    const rect = containerRef.current.getBoundingClientRect();
    const width = maxX - minX + 120;
    const height = maxY - minY + 120;

    const scaleX = rect.width / width;
    const scaleY = rect.height / height;
    const newZoom = Math.min(1.1, Math.max(0.25, Number(Math.min(scaleX, scaleY).toFixed(2))));

    setZoom(newZoom);
    setPan({
      x: Math.round((rect.width - (maxX - minX) * newZoom) / 2 - minX * newZoom),
      y: Math.round((rect.height - (maxY - minY) * newZoom) / 2 - minY * newZoom),
    });
  };

  const focusConnectionInCanvas = (conn: ResolvedConnection) => {
    setSelectedRelId(conn.id);
    onSelectEntity(conn.fkEntity);
    if (conn.fkColumn) onSelectColumn(conn.fkEntity, conn.fkColumn);
    const fkPos = nodePositions[conn.fkEntity];
    const pkPos = nodePositions[conn.pkEntity];
    if (fkPos && pkPos && containerRef.current) {
      const midX = (fkPos.x + fkPos.width / 2 + pkPos.x + pkPos.width / 2) / 2;
      const midY = (fkPos.y + fkPos.height / 2 + pkPos.y + pkPos.height / 2) / 2;
      const rect = containerRef.current.getBoundingClientRect();
      setPan({
        x: Math.round(rect.width / 2 - midX * zoom),
        y: Math.round(rect.height / 2 - midY * zoom),
      });
    }
  };

  // Focus requested entity from Schema Explorer ("See in diagram")
  useEffect(() => {
    if (!focusedEntityName) return;
    setSearchQuery(focusedEntityName);
    onSelectEntity(focusedEntityName);
    const pos = nodePositions[focusedEntityName];
    if (pos && containerRef.current) {
      const rect = containerRef.current.getBoundingClientRect();
      setPan({
        x: Math.round(rect.width / 2 - (pos.x + pos.width / 2) * zoom),
        y: Math.round(rect.height / 2 - (pos.y + Math.min(pos.height, 260) / 2) * zoom),
      });
    }
    // Intentionally react only when focusedEntityName changes so user pan/search stays free
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusedEntityName]);

  // ─── Search Highlight ──────────────────────────────────────────
  const searchMatchedEntities = useMemo(() => {
    if (!searchQuery.trim()) return new Set<string>();
    const q = searchQuery.toLowerCase();
    const set = new Set<string>();
    entities.forEach((ent) => {
      if (
        ent.name.toLowerCase().includes(q) ||
        ent.columns.some((c) => c.name.toLowerCase().includes(q))
      ) {
        set.add(ent.name);
      }
    });
    return set;
  }, [entities, searchQuery]);

  const filteredListConnections = useMemo(() => {
    const q = connSearchQuery.trim().toLowerCase();
    if (!q) return drawnConnections;
    return drawnConnections.filter((conn) =>
      `${conn.fkEntity}.${conn.fkColumn} ${conn.pkEntity}.${conn.pkColumn} ${getRelationshipDisplayLabel(conn.status)} ${conn.basis}`
        .toLowerCase()
        .includes(q)
    );
  }, [drawnConnections, connSearchQuery]);

  const confirmedCount = drawnConnections.filter((c) => c.status === 'confirmed').length;
  const likelyCount = drawnConnections.filter((c) => c.status === 'suggested').length;
  const verifiedCount = drawnConnections.filter((c) => c.status === 'uncertain' || c.status === 'inferred').length;
  const hasSavedMoves = Object.keys(draggedPositions).length > 0;

  return (
    <div className="schema-diagram-card">
      {/* Diagram Toolbar */}
      <div className="schema-diagram-toolbar">
        <div className="schema-diagram-toolbar__left">
          <div className="diagram-title-badge">
            <IconDatabase size={16} />
            <span>Interactive ER Diagram</span>
          </div>
          <span className="diagram-meta-pill">
            {entities.length} Tables · {drawnConnections.length} Connections
            {unresolvableCount > 0 && ` (${unresolvableCount} Unresolved)`}
          </span>
        </div>

        <div className="schema-diagram-toolbar__right">
          {/* Quick Search */}
          <div className="diagram-search-box">
            <IconSearch size={14} className="diagram-search-icon" />
            <input
              type="text"
              placeholder="Highlight table or column…"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="diagram-search-input"
            />
          </div>

          {/* Zoom & Layout controls */}
          <div className="diagram-btn-group">
            <button
              type="button"
              className="diagram-btn"
              onClick={handleZoomIn}
              title="Zoom In"
              aria-label="Zoom In"
            >
              <IconZoomIn size={15} />
            </button>
            <span className="diagram-zoom-level">{Math.round(zoom * 100)}%</span>
            <button
              type="button"
              className="diagram-btn"
              onClick={handleZoomOut}
              title="Zoom Out"
              aria-label="Zoom Out"
            >
              <IconZoomOut size={15} />
            </button>
            <button
              type="button"
              className="diagram-btn"
              onClick={handleResetZoom}
              title="Reset Pan & Zoom"
              aria-label="Reset Pan & Zoom"
            >
              <IconReset size={15} />
            </button>
            <button
              type="button"
              className="diagram-btn"
              onClick={handleFitToView}
              title="Fit to Screen"
              aria-label="Fit to Screen"
            >
              <IconMaximize size={15} />
            </button>
          </div>

          {hasSavedMoves && (
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              onClick={handleResetLayout}
              title="Restore default spaced table layout"
              style={{ fontSize: 11, padding: '4px 10px' }}
            >
              Reset Layout
            </button>
          )}
        </div>
      </div>

      {/* Legend Bar */}
      <div className="diagram-legend-bar">
        <div className="diagram-legend-items">
          <div className="diagram-legend-item">
            <span className="legend-line legend-line--confirmed" />
            <span>{LINK_STATUS_LABELS.sure} Link ({confirmedCount})</span>
          </div>
          <div className="diagram-legend-item">
            <span className="legend-line legend-line--suggested" />
            <span>{LINK_STATUS_LABELS.likely} Link ({likelyCount})</span>
          </div>
          <div className="diagram-legend-item">
            <span className="legend-line legend-line--uncertain" />
            <span>{LINK_STATUS_LABELS.not_sure} Link ({verifiedCount})</span>
          </div>
          <div className="diagram-legend-item">
            <span className="legend-pk-badge">PK</span>
            <span>Primary Key</span>
          </div>
          <div className="diagram-legend-item">
            <span className="legend-fk-badge">FK</span>
            <span>Foreign Key</span>
          </div>
        </div>

        {unresolvableCount > 0 && (
          <div className="diagram-unmapped-hint">
            <IconInfo size={14} />
            <span>
              {unresolvableCount} relationship{unresolvableCount > 1 ? 's' : ''} missing matching entities
            </span>
          </div>
        )}
      </div>

      {/* Canvas Area */}
      <div
        ref={containerRef}
        className={`schema-canvas-container ${isPanning ? 'schema-canvas-container--panning' : ''}`}
        onMouseDown={handleCanvasMouseDown}
      >
        <div
          className="schema-canvas-world"
          style={{
            transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
            transformOrigin: '0 0',
          }}
        >
          {/* SVG Connectors Layer (dynamic bounds allow dragging cards anywhere, including negative coords) */}
          <svg
            className="schema-svg-layer"
            viewBox={`${svgBounds.minX} ${svgBounds.minY} ${svgBounds.width} ${svgBounds.height}`}
            style={{
              width: svgBounds.width,
              height: svgBounds.height,
              position: 'absolute',
              top: svgBounds.minY,
              left: svgBounds.minX,
              pointerEvents: 'none',
              zIndex: 1,
              overflow: 'visible',
            }}
          >
            <defs>
              <marker
                id="marker-confirmed"
                viewBox="0 0 10 10"
                refX="8"
                refY="5"
                markerWidth="6"
                markerHeight="6"
                orient="auto-start-reverse"
              >
                <path d="M 0 1 L 10 5 L 0 9 z" fill="#064ee3" />
              </marker>
              <marker
                id="marker-suggested"
                viewBox="0 0 10 10"
                refX="8"
                refY="5"
                markerWidth="6"
                markerHeight="6"
                orient="auto-start-reverse"
              >
                <path d="M 0 1 L 10 5 L 0 9 z" fill="#7c3aed" />
              </marker>
              <marker
                id="marker-uncertain"
                viewBox="0 0 10 10"
                refX="8"
                refY="5"
                markerWidth="6"
                markerHeight="6"
                orient="auto-start-reverse"
              >
                <path d="M 0 1 L 10 5 L 0 9 z" fill="#d97706" />
              </marker>
              <marker
                id="marker-highlight"
                viewBox="0 0 10 10"
                refX="8"
                refY="5"
                markerWidth="7"
                markerHeight="7"
                orient="auto-start-reverse"
              >
                <path d="M 0 1 L 10 5 L 0 9 z" fill="#0540b8" />
              </marker>
            </defs>

            {orderedConnections.map((conn) => {
              const edge = routedEdges[conn.id];
              if (!edge) return null;

              const isConfirmed = conn.status === 'confirmed';
              const isSuggested = conn.status === 'suggested';
              const isHighlighted = activeRelId === conn.id;
              const isDimmed = Boolean(activeRelId && !isHighlighted);

              const baseStroke = isConfirmed ? '#064ee3' : isSuggested ? '#7c3aed' : '#d97706';

              return (
                <g
                  key={conn.id}
                  className={`schema-rel-group ${isHighlighted ? 'schema-rel-group--hovered' : ''}`}
                  onMouseEnter={() => setHoveredRelId(conn.id)}
                  onMouseLeave={() => setHoveredRelId((prev) => (prev === conn.id ? null : prev))}
                  onClick={(e) => {
                    e.stopPropagation();
                    setSelectedRelId((prev) => (prev === conn.id ? null : conn.id));
                    onSelectEntity(conn.fkEntity);
                    if (conn.fkColumn) onSelectColumn(conn.fkEntity, conn.fkColumn);
                  }}
                  style={{ pointerEvents: 'auto', cursor: 'pointer', opacity: isDimmed ? 0.3 : 1 }}
                >
                  {/* Wide transparent hit area for easy hover and click */}
                  <path
                    className="schema-rel-hit"
                    d={edge.pathD}
                    fill="none"
                    stroke="transparent"
                    strokeWidth="16"
                  />

                  {isHighlighted && (
                    <path
                      d={edge.pathD}
                      fill="none"
                      stroke="rgba(6, 78, 227, 0.22)"
                      strokeWidth="8"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  )}

                  <path
                    d={edge.pathD}
                    fill="none"
                    stroke={isHighlighted ? '#0540b8' : baseStroke}
                    strokeWidth={isHighlighted ? 2.8 : isConfirmed ? 2.0 : 1.7}
                    strokeDasharray={isConfirmed ? undefined : isSuggested ? '6,3' : '5,4'}
                    strokeLinejoin="round"
                    markerEnd={
                      isHighlighted
                        ? 'url(#marker-highlight)'
                        : isConfirmed
                        ? 'url(#marker-confirmed)'
                        : isSuggested
                        ? 'url(#marker-suggested)'
                        : 'url(#marker-uncertain)'
                    }
                  />

                  {/* Small dot at the exact FK origin column */}
                  <circle
                    cx={edge.startX}
                    cy={edge.startY}
                    r={isHighlighted ? 4 : 2.8}
                    fill={isHighlighted ? '#0540b8' : baseStroke}
                  />
                </g>
              );
            })}
          </svg>

          {/* HTML Entity Nodes Layer */}
          {entities.map((entity) => {
            const pos = nodePositions[entity.name] || {
              x: 80,
              y: 80,
              width: DEFAULT_CARD_DIMENSIONS.width,
              height: computeCardHeight(entity.columns.length, DEFAULT_CARD_DIMENSIONS),
            };
            const isSelected = selectedEntityName === entity.name;
            const isSearchMatched = searchMatchedEntities.has(entity.name);
            const isDragging = draggingEntity === entity.name;

            return (
              <div
                key={entity.id}
                className={`schema-table-node ${isSelected ? 'schema-table-node--selected' : ''} ${
                  isSearchMatched ? 'schema-table-node--search-match' : ''
                } ${isDragging ? 'schema-table-node--dragging' : ''}`}
                style={{
                  transform: `translate(${pos.x}px, ${pos.y}px)`,
                  width: pos.width,
                  position: 'absolute',
                  top: 0,
                  left: 0,
                  zIndex: isDragging ? 15 : 2,
                }}
                onClick={(e) => {
                  e.stopPropagation();
                  onSelectEntity(entity.name);
                }}
              >
                {/* Entity Node Header */}
                <div
                  className="schema-table-node__header"
                  onMouseDown={(e) => handleNodeHeaderMouseDown(e, entity.name)}
                >
                  <div className="schema-table-node__title">
                    <IconDatabase size={15} className="schema-table-node__icon" />
                    <span title={entity.name}>{entity.name}</span>
                  </div>
                  <span className="schema-table-node__badge">
                    {entity.columns.length} col{entity.columns.length !== 1 ? 's' : ''}
                  </span>
                </div>

                {/* Entity Node Columns List (unclipped so every column aligns with its exact connector Y) */}
                <div className="schema-table-node__columns">
                  {entity.columns.map((col) => {
                    const isColSelected = isSelected && selectedColumnName === col.name;
                    const isActiveFk = Boolean(
                      activeConnection &&
                      activeConnection.fkEntity === entity.name &&
                      activeConnection.fkColumn.toLowerCase() === col.name.toLowerCase()
                    );
                    const isActivePk = Boolean(
                      activeConnection &&
                      activeConnection.pkEntity === entity.name &&
                      activeConnection.pkColumn.toLowerCase() === col.name.toLowerCase()
                    );

                    return (
                      <div
                        key={col.id}
                        className={`schema-table-node__col-row ${
                          isColSelected ? 'schema-table-node__col-row--selected' : ''
                        } ${isActiveFk ? 'schema-table-node__col-row--rel-fk' : ''} ${
                          isActivePk ? 'schema-table-node__col-row--rel-pk' : ''
                        }`}
                        onClick={(e) => {
                          e.stopPropagation();
                          onSelectEntity(entity.name);
                          onSelectColumn(entity.name, col.name);
                        }}
                        title={`${col.name} (${col.data_type})${
                          col.sources.length > 0
                            ? ` · Source: ${col.sources.map((s) => `${s.table}.${s.column}`).join(', ')}`
                            : ''
                        }`}
                      >
                        <div className="schema-table-node__col-left">
                          {col.is_primary_key && (
                            <span className="schema-col-key schema-col-key--pk" title="Primary Key">
                              <IconKey size={11} />
                            </span>
                          )}
                          {!col.is_primary_key && col.is_foreign_key && (
                            <span className="schema-col-key schema-col-key--fk" title="Foreign Key">
                              FK
                            </span>
                          )}
                          <span className="schema-col-name">{col.name}</span>
                        </div>

                        <div className="schema-table-node__col-right">
                          <span className="schema-col-type">{col.data_type}</span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>

        {/* Connection Detail Popover (shown on hover or click) */}
        {activeConnection && (
          <div
            className="diagram-rel-popover"
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="diagram-rel-popover__header">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <span className={statusPillClass(activeConnection.status)}>
                  {getRelationshipDisplayLabel(activeConnection.status)}
                </span>
                <span className="diagram-rel-popover__title">
                  {activeConnection.fkEntity}.{activeConnection.fkColumn} → {activeConnection.pkEntity}.{activeConnection.pkColumn}
                </span>
              </div>
              {selectedRelId === activeConnection.id && (
                <button
                  type="button"
                  className="diagram-btn"
                  onClick={() => setSelectedRelId(null)}
                  title="Close connection details"
                  aria-label="Close connection details"
                >
                  <IconX size={13} />
                </button>
              )}
            </div>
            <p className="diagram-rel-popover__basis">
              <strong>Basis:</strong> {activeConnection.basis}
            </p>
          </div>
        )}
      </div>

      {/* Connections List below diagram */}
      {showConnectionsList && (
        <div className="diagram-connections-section" id="diagram-connections-list">
          <div className="diagram-connections-header">
            <div>
              <h3 className="diagram-connections-title">
                Connections ({drawnConnections.length})
              </h3>
              <p style={{ margin: '2px 0 0', fontSize: 12, color: 'var(--color-text-secondary)' }}>
                Every unique connection drawn in the diagram above and its basis. Click any row to focus it on the canvas.
              </p>
            </div>
            <div className="diagram-search-box" style={{ minWidth: 240 }}>
              <IconSearch size={14} className="diagram-search-icon" />
              <input
                type="text"
                placeholder="Filter connections or basis…"
                value={connSearchQuery}
                onChange={(e) => setConnSearchQuery(e.target.value)}
                className="diagram-search-input"
              />
            </div>
          </div>

          <div className="diagram-connections-table-wrap">
            <table className="diagram-connections-table">
              <thead>
                <tr>
                  <th style={{ width: '24%' }}>FK Column</th>
                  <th style={{ width: '24%' }}>PK Column</th>
                  <th style={{ width: '10%' }}>Status</th>
                  <th style={{ width: '42%' }}>Basis</th>
                </tr>
              </thead>
              <tbody>
                {filteredListConnections.length === 0 ? (
                  <tr>
                    <td colSpan={4} style={{ textAlign: 'center', color: 'var(--color-text-secondary)', padding: 18 }}>
                      No connections match this filter.
                    </td>
                  </tr>
                ) : (
                  filteredListConnections.map((conn) => {
                    const isRowActive = activeRelId === conn.id;
                    return (
                      <tr
                        key={conn.id}
                        className={isRowActive ? 'diagram-conn-row--active' : ''}
                        onMouseEnter={() => setHoveredRelId(conn.id)}
                        onMouseLeave={() => setHoveredRelId((prev) => (prev === conn.id ? null : prev))}
                        onClick={() => focusConnectionInCanvas(conn)}
                      >
                        <td style={{ fontFamily: 'monospace', fontSize: 11.5, fontWeight: 600 }}>
                          {conn.fkEntity}.{conn.fkColumn}
                        </td>
                        <td style={{ fontFamily: 'monospace', fontSize: 11.5, fontWeight: 600 }}>
                          {conn.pkEntity}.{conn.pkColumn}
                        </td>
                        <td>
                          <span className={statusPillClass(conn.status)}>
                            {getRelationshipDisplayLabel(conn.status)}
                          </span>
                        </td>
                        <td style={{ color: 'var(--color-text-secondary)', lineHeight: 1.45 }}>
                          {conn.basis}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}

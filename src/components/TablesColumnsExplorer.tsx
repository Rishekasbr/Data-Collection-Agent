import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import type { ConsolidatedEntity, ConsolidatedColumn } from '../types/schema';
import {
  IconDatabase,
  IconKey,
  IconSearch,
  IconFilter,
  IconChevronDown,
  IconChevronUp,
  IconLayers,
  IconChevronRight,
  IconInfo,
  IconX,
} from './Icons';

interface TablesColumnsExplorerProps {
  entities: ConsolidatedEntity[];
  sourceDatasets: string[];
  selectedEntityName: string | null;
  selectedColumnName: string | null;
  onSelectEntity: (entityName: string) => void;
  onSelectColumn: (entityName: string, columnName: string) => void;
  onClearColumnSelection?: () => void;
}

function formatSimpleSourceLine(s: { dataset: string; table: string; column: string }): string {
  return [s.dataset, s.table, s.column].filter(Boolean).join(' > ');
}

export function TablesColumnsExplorer({
  entities,
  sourceDatasets,
  selectedEntityName,
  selectedColumnName,
  onSelectEntity,
  onSelectColumn,
  onClearColumnSelection,
}: TablesColumnsExplorerProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [datasetFilter, setDatasetFilter] = useState<string>('all');
  const [onlyMultiSource, setOnlyMultiSource] = useState(false);
  const [expandedEntities, setExpandedEntities] = useState<Record<string, boolean>>(() => {
    const initial: Record<string, boolean> = {};
    entities.forEach((e) => {
      initial[e.name] = true;
    });
    return initial;
  });

  const inlinePanelRef = useRef<HTMLTableRowElement | null>(null);

  useEffect(() => {
    if (selectedEntityName && selectedColumnName && inlinePanelRef.current) {
      inlinePanelRef.current.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }, [selectedEntityName, selectedColumnName]);

  // Toggle single entity
  const toggleEntity = (entityName: string) => {
    setExpandedEntities((prev) => ({
      ...prev,
      [entityName]: !(prev[entityName] ?? true),
    }));
  };

  // Expand all / collapse all
  const handleExpandAll = () => {
    const next: Record<string, boolean> = {};
    entities.forEach((e) => {
      next[e.name] = true;
    });
    setExpandedEntities(next);
  };

  const handleCollapseAll = () => {
    const next: Record<string, boolean> = {};
    entities.forEach((e) => {
      next[e.name] = false;
    });
    setExpandedEntities(next);
  };

  // Filter entities and columns based on search, dataset filter, and multi-source flag
  const filteredEntities = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();

    return entities
      .map((entity) => {
        const entityNameMatches = entity.name.toLowerCase().includes(query);

        // Filter columns
        const matchedColumns = entity.columns.filter((col) => {
          const colNameMatches = col.name.toLowerCase().includes(query);
          const colTypeMatches = col.data_type.toLowerCase().includes(query);
          const sourceTableMatches = col.sources.some(
            (s) =>
              s.table.toLowerCase().includes(query) ||
              s.column.toLowerCase().includes(query) ||
              s.dataset.toLowerCase().includes(query)
          );

          const matchesQuery = !query || entityNameMatches || colNameMatches || colTypeMatches || sourceTableMatches;

          // Dataset filter
          const matchesDataset =
            datasetFilter === 'all' ||
            col.sources.some((s) => s.dataset === datasetFilter) ||
            entity.source_tables?.some((st) => st.dataset === datasetFilter);

          // Multi-source filter
          const matchesMultiSource = !onlyMultiSource || col.sources.length > 1;

          return matchesQuery && matchesDataset && matchesMultiSource;
        });

        // Entity is included if query matches entity or if it has matching columns
        const isIncluded =
          (entityNameMatches && datasetFilter === 'all' && !onlyMultiSource) ||
          matchedColumns.length > 0;

        return {
          ...entity,
          columns: isIncluded ? (query || datasetFilter !== 'all' || onlyMultiSource ? matchedColumns : entity.columns) : [],
          isIncluded,
        };
      })
      .filter((e) => e.isIncluded);
  }, [entities, searchQuery, datasetFilter, onlyMultiSource]);

  const totalFilteredColumns = filteredEntities.reduce((sum, e) => sum + e.columns.length, 0);

  const handleColumnClick = (entityName: string, columnName: string) => {
    if (selectedEntityName === entityName && selectedColumnName === columnName) {
      onClearColumnSelection?.();
      return;
    }
    onSelectEntity(entityName);
    onSelectColumn(entityName, columnName);
  };

  return (
    <div className="explorer-card">
      {/* Explorer Header */}
      <div className="explorer-header">
        <div>
          <h3 className="explorer-title">
            <IconLayers size={18} className="explorer-title-icon" />
            Columns, simplified
          </h3>
          <p className="explorer-subtitle">
            Browse every table column, its type, and where it came from. Click any row to see its full origin.
          </p>
        </div>

        {/* Expand / Collapse Controls */}
        <div className="explorer-actions">
          <button type="button" className="btn btn--secondary btn--sm" onClick={handleExpandAll}>
            <IconChevronDown size={13} />
            Expand All
          </button>
          <button type="button" className="btn btn--secondary btn--sm" onClick={handleCollapseAll}>
            <IconChevronUp size={13} />
            Collapse All
          </button>
        </div>
      </div>

      {/* Filter & Search Bar */}
      <div className="explorer-toolbar">
        {/* Search Input */}
        <div className="explorer-search">
          <IconSearch size={15} className="explorer-search__icon" />
          <input
            type="text"
            className="explorer-search__input"
            placeholder="Search tables, columns, or original files…"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
          />
          {searchQuery && (
            <button
              type="button"
              className="explorer-search__clear"
              onClick={() => setSearchQuery('')}
              aria-label="Clear search"
            >
              ×
            </button>
          )}
        </div>

        {/* Dataset Filter Dropdown */}
        {sourceDatasets.length > 0 && (
          <div className="explorer-filter-group">
            <IconFilter size={14} style={{ color: 'var(--color-text-secondary)' }} />
            <span style={{ fontSize: 13, color: 'var(--color-text-secondary)' }}>Dataset:</span>
            <select
              className="explorer-select"
              value={datasetFilter}
              onChange={(e) => setDatasetFilter(e.target.value)}
            >
              <option value="all">All Datasets ({sourceDatasets.length})</option>
              {sourceDatasets.map((ds) => (
                <option key={ds} value={ds}>
                  {ds}
                </option>
              ))}
            </select>
          </div>
        )}

        {/* Multi-source toggle chip */}
        <button
          type="button"
          className={`explorer-toggle-chip ${onlyMultiSource ? 'explorer-toggle-chip--active' : ''}`}
          onClick={() => setOnlyMultiSource((v) => !v)}
        >
          <span>Multi-source Columns Only</span>
        </button>

        <span className="explorer-counter">
          Showing {filteredEntities.length} table{filteredEntities.length !== 1 ? 's' : ''} ({totalFilteredColumns} column{totalFilteredColumns !== 1 ? 's' : ''})
        </span>
      </div>

      {/* Entity Table List */}
      <div className="explorer-entity-list">
        {filteredEntities.length === 0 ? (
          <div className="explorer-empty-state">
            <IconInfo size={24} style={{ color: 'var(--color-text-tertiary)', marginBottom: 8 }} />
            <p style={{ fontWeight: 500 }}>No matching tables or columns found</p>
            <p style={{ fontSize: 13, color: 'var(--color-text-secondary)' }}>
              Try adjusting your search keywords or dataset filter.
            </p>
          </div>
        ) : (
          filteredEntities.map((entity) => {
            const isExpanded = expandedEntities[entity.name] ?? true;
            const isSelected = selectedEntityName === entity.name;

            return (
              <div
                key={entity.id}
                className={`explorer-entity-card ${isSelected ? 'explorer-entity-card--selected' : ''}`}
              >
                {/* Entity Accordion Header */}
                <div
                  className="explorer-entity-header"
                  onClick={() => {
                    toggleEntity(entity.name);
                    onSelectEntity(entity.name);
                  }}
                >
                  <div className="explorer-entity-header__left">
                    <button
                      type="button"
                      className="explorer-entity-toggle"
                      aria-label={isExpanded ? 'Collapse table' : 'Expand table'}
                      onClick={(e) => {
                        e.stopPropagation();
                        toggleEntity(entity.name);
                      }}
                    >
                      {isExpanded ? <IconChevronDown size={16} /> : <IconChevronRight size={16} />}
                    </button>

                    <div className="explorer-entity-name-group">
                      <IconDatabase size={16} className="explorer-entity-icon" />
                      <span className="explorer-entity-name">{entity.name}</span>
                    </div>

                    <span className="dataset-card__badge badge--info" style={{ fontSize: 11 }}>
                      {entity.columns.length} column{entity.columns.length !== 1 ? 's' : ''}
                    </span>

                    {/* Source Datasets Tag list */}
                    {entity.source_tables && entity.source_tables.length > 0 && (
                      <div className="explorer-entity-source-tags">
                        {entity.source_tables.map((st, i) => (
                          <span key={i} className="source-table-tag" title={`Original file: ${st.dataset || 'Dataset'} > ${st.table}`}>
                            {st.dataset ? `${st.dataset} > ` : ''}{st.table}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                </div>

                {/* Entity Description if available */}
                {entity.description && isExpanded && (
                  <div className="explorer-entity-desc">{entity.description}</div>
                )}

                {/* Entity Columns Table */}
                {isExpanded && (
                  <div className="explorer-columns-table-container">
                    <table className="explorer-columns-table">
                      <thead>
                        <tr>
                          <th style={{ width: '30%' }}>Column</th>
                          <th style={{ width: '14%' }}>Data Type</th>
                          <th style={{ width: '42%' }}>Where it came from</th>
                          <th style={{ width: '14%', textAlign: 'right' }}>Details</th>
                        </tr>
                      </thead>
                      <tbody>
                        {entity.columns.map((col: ConsolidatedColumn) => {
                          const isColSelected = isSelected && selectedColumnName === col.name;
                          const tooltipText = col.sources.map(formatSimpleSourceLine).join('\n');

                          return (
                            <Fragment key={col.id}>
                              <tr
                                className={`explorer-col-row ${isColSelected ? 'explorer-col-row--selected' : ''}`}
                                onClick={() => handleColumnClick(entity.name, col.name)}
                              >
                                {/* Column Name */}
                                <td>
                                  <div className="explorer-col-name-cell">
                                    {col.is_primary_key && (
                                      <span className="schema-col-key schema-col-key--pk" title="Primary Key">
                                        <IconKey size={11} /> PK
                                      </span>
                                    )}
                                    {!col.is_primary_key && col.is_foreign_key && (
                                      <span className="schema-col-key schema-col-key--fk" title="Foreign Key">
                                        FK
                                      </span>
                                    )}
                                    <span className="explorer-col-name-text">{col.name}</span>
                                  </div>
                                  {col.description && (
                                    <div className="explorer-col-desc">{col.description}</div>
                                  )}
                                </td>

                                {/* Data Type */}
                                <td>
                                  <span className="schema-col-type schema-col-type--pill">
                                    {col.data_type}
                                  </span>
                                </td>

                                {/* Simplified Origin Line */}
                                <td>
                                  {col.sources.length === 0 ? (
                                    <span className="source-ref-none">Direct / workflow value</span>
                                  ) : col.sources.length === 1 ? (
                                    <span className="explorer-origin-line">
                                      {formatSimpleSourceLine(col.sources[0])}
                                    </span>
                                  ) : (
                                    <span
                                      className="multi-source-indicator"
                                      title={tooltipText}
                                      style={{ marginTop: 0 }}
                                    >
                                      Combined from {col.sources.length} places
                                    </span>
                                  )}
                                </td>

                                {/* Details Toggle */}
                                <td style={{ textAlign: 'right' }}>
                                  <button
                                    type="button"
                                    className="btn btn--secondary btn--sm"
                                    style={{ padding: '2px 8px', fontSize: 11 }}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      handleColumnClick(entity.name, col.name);
                                    }}
                                  >
                                    {isColSelected ? 'Hide' : 'Where it came from'}
                                  </button>
                                </td>
                              </tr>

                              {isColSelected && (
                                <tr ref={inlinePanelRef} className="explorer-origin-detail-row">
                                  <td colSpan={4}>
                                    <div className="explorer-origin-panel">
                                      <div className="explorer-origin-panel__header">
                                        <div>
                                          <strong>Where it came from:</strong>{' '}
                                          <span>
                                            {entity.name}.{col.name}
                                          </span>{' '}
                                          <span className="schema-col-type schema-col-type--pill">
                                            {col.data_type}
                                          </span>
                                        </div>
                                        <button
                                          type="button"
                                          className="modal__close"
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            onClearColumnSelection?.();
                                          }}
                                          aria-label="Close origin details"
                                        >
                                          <IconX size={15} />
                                        </button>
                                      </div>

                                      {col.sources.length === 0 ? (
                                        <p className="explorer-origin-panel__empty">
                                          Created directly in the consolidated schema (no original file column listed).
                                        </p>
                                      ) : (
                                        <ul className="explorer-origin-panel__list">
                                          {col.sources.map((src, sIdx) => (
                                            <li key={sIdx} className="explorer-origin-panel__item">
                                              <span>{formatSimpleSourceLine(src)}</span>
                                              {typeof src.confidence === 'number' && (
                                                <span className="dataset-card__badge badge--info" style={{ fontSize: 10 }}>
                                                  {Math.round(src.confidence * 100)}% match
                                                </span>
                                              )}
                                              {src.notes && (
                                                <span style={{ color: 'var(--color-text-tertiary)', fontSize: 12 }}>
                                                  — {src.notes}
                                                </span>
                                              )}
                                            </li>
                                          ))}
                                        </ul>
                                      )}
                                    </div>
                                  </td>
                                </tr>
                              )}
                            </Fragment>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}

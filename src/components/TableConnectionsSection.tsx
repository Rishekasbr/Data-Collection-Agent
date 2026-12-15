import type { ConsolidatedEntity } from '../types/schema';
import {
  describeTableConnections,
  type ExplorerLinkTier,
  type TableConnectionItem,
} from '../utils/schemaExplorerHelpers';
import { IconDatabase, IconEye, IconLink, IconArrowRight } from './Icons';

interface TableConnectionsSectionProps {
  entities: ConsolidatedEntity[];
  connectionsByTable: Map<string, TableConnectionItem[]>;
  highlightedTable: string | null;
  onFocusTableCard: (tableName: string) => void;
  onOpenDiagram: (entityName: string) => void;
}

function tierBadgeClass(tier: ExplorerLinkTier): string {
  if (tier === 'sure') return 'badge--info';
  if (tier === 'likely') return 'badge--purple';
  if (tier === 'not_sure') return 'badge--warning';
  return 'badge--neutral';
}

export function TableConnectionsSection({
  entities,
  connectionsByTable,
  highlightedTable,
  onFocusTableCard,
  onOpenDiagram,
}: TableConnectionsSectionProps) {
  const scrollToTableCard = (targetTable: string) => {
    onFocusTableCard(targetTable);
    const el = document.getElementById(`table-conn-card-${targetTable}`);
    el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  };

  return (
    <div className="explorer-card" style={{ marginBottom: 24 }}>
      <div className="explorer-header" style={{ marginBottom: 16 }}>
        <div>
          <h3 className="explorer-title">
            <IconLink size={18} className="explorer-title-icon" />
            How your tables connect
          </h3>
          <p className="explorer-subtitle">
            Each table card explains what it connects to in plain words. Click any linked table to jump to its card.
          </p>
        </div>
      </div>

      <div className="explorer-conn-grid">
        {entities.map((entity) => {
          const conns = connectionsByTable.get(entity.name) || [];
          const sentence = describeTableConnections(entity.name, conns);
          const isHighlighted = highlightedTable === entity.name;

          return (
            <div
              key={entity.id}
              id={`table-conn-card-${entity.name}`}
              className={`explorer-entity-card explorer-conn-card ${
                isHighlighted ? 'explorer-entity-card--selected' : ''
              }`}
            >
              <div className="explorer-conn-card__header">
                <div className="explorer-conn-card__title-row">
                  <IconDatabase size={16} className="explorer-entity-icon explorer-conn-card__icon" />
                  <span className="explorer-entity-name explorer-conn-card__name" title={entity.name}>
                    {entity.name}
                  </span>
                </div>

                <div className="explorer-conn-card__meta-row">
                  <span className="dataset-card__badge badge--info explorer-conn-cols-badge">
                    {entity.columns.length} cols
                  </span>

                  <button
                    type="button"
                    className="btn btn--secondary btn--sm explorer-conn-diagram-btn"
                    onClick={() => onOpenDiagram(entity.name)}
                  >
                    <IconEye size={12} />
                    See in diagram
                  </button>
                </div>
              </div>

              <div className="explorer-conn-card__body">
                {conns.length === 0 ? (
                  <p className="explorer-conn-empty">No links found.</p>
                ) : (
                  <>
                    <p className="explorer-conn-sentence">{sentence}</p>
                    <div className="explorer-conn-list-wrap">
                      <div className="explorer-conn-list-title">Connected to ({conns.length})</div>
                      <ul className="explorer-conn-list">
                        {conns.map((c) => (
                          <li key={`${entity.name}-${c.linkId}-${c.thisColumn}-${c.otherColumn}`} className="explorer-conn-item">
                            <button
                              type="button"
                              className="explorer-conn-target-btn"
                              onClick={() => scrollToTableCard(c.otherTable)}
                              title={`Jump to ${c.otherTable} card`}
                            >
                              {c.otherTable}
                            </button>

                            <span className="explorer-conn-join-cols">
                              <code>{c.thisColumn || '*'}</code>
                              <IconArrowRight size={11} />
                              <code>{c.otherColumn || '*'}</code>
                            </span>

                            <span className={`dataset-card__badge ${tierBadgeClass(c.tier)}`} style={{ fontSize: 10 }}>
                              {c.tierLabel}
                            </span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  </>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

import { useState } from 'react';
import type { ConsolidatedEntity } from '../types/schema';
import type { ExplorerLink, ExplorerLinkTier } from '../utils/schemaExplorerHelpers';
import { IconTable, IconArrowRight } from './Icons';

interface ConnectionMatrixGridProps {
  entities: ConsolidatedEntity[];
  links: ExplorerLink[];
}

function tierColor(tier: ExplorerLinkTier): string {
  if (tier === 'sure') return 'var(--color-primary)';
  if (tier === 'likely') return '#7c3aed';
  return 'var(--color-warning)';
}

function tierBadgeClass(tier: ExplorerLinkTier): string {
  if (tier === 'sure') return 'badge--info';
  if (tier === 'likely') return 'badge--purple';
  if (tier === 'not_sure') return 'badge--warning';
  return 'badge--neutral';
}

function strongestTier(pairLinks: ExplorerLink[]): ExplorerLinkTier {
  if (pairLinks.some((l) => l.tier === 'sure')) return 'sure';
  if (pairLinks.some((l) => l.tier === 'likely')) return 'likely';
  if (pairLinks.some((l) => l.tier === 'not_sure')) return 'not_sure';
  return 'same_name';
}

export function ConnectionMatrixGrid({ entities, links }: ConnectionMatrixGridProps) {
  const [selectedPair, setSelectedPair] = useState<{ row: string; col: string } | null>(null);

  const findPairLinks = (a: string, b: string): ExplorerLink[] => {
    if (a === b) return [];
    return links.filter(
      (l) =>
        (l.source_entity === a && l.target_entity === b) ||
        (l.source_entity === b && l.target_entity === a)
    );
  };

  const activePairLinks = selectedPair ? findPairLinks(selectedPair.row, selectedPair.col) : [];

  return (
    <div className="explorer-card" style={{ marginBottom: 24 }}>
      <div className="explorer-header" style={{ marginBottom: 14 }}>
        <div>
          <h3 className="explorer-title">
            <IconTable size={18} className="explorer-title-icon" />
            Simple connection grid
          </h3>
          <p className="explorer-subtitle">
            Each tick shows that two tables are linked. Click any tick to see the joining columns below.
          </p>
        </div>
      </div>

      <div className="explorer-matrix-scroll">
        <table className="explorer-matrix-table">
          <thead>
            <tr>
              <th className="explorer-matrix-corner">Table</th>
              {entities.map((colEnt) => (
                <th key={colEnt.id} className="explorer-matrix-col-head" title={colEnt.name}>
                  <span className="explorer-matrix-col-label">{colEnt.name}</span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {entities.map((rowEnt) => (
              <tr key={rowEnt.id}>
                <th className="explorer-matrix-row-head" title={rowEnt.name}>
                  {rowEnt.name}
                </th>
                {entities.map((colEnt) => {
                  if (rowEnt.name === colEnt.name) {
                    return (
                      <td key={colEnt.id} className="explorer-matrix-cell explorer-matrix-cell--diag">
                        —
                      </td>
                    );
                  }
                  const pairLinks = findPairLinks(rowEnt.name, colEnt.name);
                  const isSelected =
                    selectedPair &&
                    ((selectedPair.row === rowEnt.name && selectedPair.col === colEnt.name) ||
                      (selectedPair.row === colEnt.name && selectedPair.col === rowEnt.name));

                  if (pairLinks.length === 0) {
                    return (
                      <td key={colEnt.id} className="explorer-matrix-cell">
                        <span className="explorer-matrix-dot">·</span>
                      </td>
                    );
                  }

                  const topTier = strongestTier(pairLinks);
                  return (
                    <td
                      key={colEnt.id}
                      className={`explorer-matrix-cell ${isSelected ? 'explorer-matrix-cell--selected' : ''}`}
                    >
                      <button
                        type="button"
                        className="explorer-matrix-tick-btn"
                        style={{ color: tierColor(topTier) }}
                        onClick={() => setSelectedPair({ row: rowEnt.name, col: colEnt.name })}
                        title={`${rowEnt.name} ↔ ${colEnt.name}: ${pairLinks.length} link${pairLinks.length === 1 ? '' : 's'}`}
                      >
                        ✓{pairLinks.length > 1 ? <sub>{pairLinks.length}</sub> : null}
                      </button>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {selectedPair && (
        <div className="explorer-matrix-detail">
          <div className="explorer-matrix-detail__head">
            <span>
              Links between <strong>{selectedPair.row}</strong> and <strong>{selectedPair.col}</strong>
            </span>
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              style={{ padding: '2px 8px', fontSize: 11 }}
              onClick={() => setSelectedPair(null)}
            >
              Close
            </button>
          </div>
          {activePairLinks.length === 0 ? (
            <p className="explorer-conn-empty">No active links between these two tables.</p>
          ) : (
            <ul className="explorer-conn-list" style={{ marginTop: 8 }}>
              {activePairLinks.map((l) => (
                <li key={l.id} className="explorer-conn-item">
                  <span className="explorer-conn-join-cols">
                    <strong>{l.source_entity}</strong>.<code>{l.source_column || '*'}</code>
                    <IconArrowRight size={11} />
                    <strong>{l.target_entity}</strong>.<code>{l.target_column || '*'}</code>
                  </span>
                  <span className={`dataset-card__badge ${tierBadgeClass(l.tier)}`} style={{ fontSize: 10 }}>
                    {l.tierLabel}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

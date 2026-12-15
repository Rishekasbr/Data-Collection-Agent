import type { SchemaSummary } from '../types/schema';
import { LINK_STATUS_LABELS } from '../utils/schemaExplorerHelpers';
import { IconDatabase, IconTable, IconLink } from './Icons';

interface SchemaSummaryCardsProps {
  summary?: SchemaSummary;
  tablesCount?: number;
  columnsCount?: number;
  linksCount?: number;
  sureCount?: number;
  likelyCount?: number;
  notSureCount?: number;
  sameNameCount?: number;
}

export function SchemaSummaryCards({
  summary,
  tablesCount: tablesProp,
  columnsCount: columnsProp,
  linksCount: linksProp,
  sureCount: sureProp,
  likelyCount: likelyProp,
  notSureCount: notSureProp,
  sameNameCount: sameNameProp,
}: SchemaSummaryCardsProps) {
  const tablesCount = tablesProp ?? summary?.total_entities ?? 0;
  const columnsCount = columnsProp ?? summary?.total_columns ?? 0;
  const sureCount = sureProp ?? summary?.confirmed_relationships ?? 0;
  const likelyCount = likelyProp ?? summary?.suggested_relationships ?? 0;
  const notSureCount = notSureProp ?? summary?.uncertain_relationships ?? 0;
  const sameNameCount = sameNameProp ?? 0;
  const linksCount = linksProp ?? (sureCount + likelyCount + notSureCount + sameNameCount);

  return (
    <div style={{ marginBottom: 24 }}>
      <p className="explorer-summary-sentence">
        Your data has <strong>{tablesCount}</strong> table{tablesCount === 1 ? '' : 's'} and{' '}
        <strong>{columnsCount}</strong> column{columnsCount === 1 ? '' : 's'}.{' '}
        <strong>{linksCount}</strong> link{linksCount === 1 ? '' : 's'} connect them.
      </p>

      <div className="summary-grid">
        <div className="metric-card">
          <div className="metric-card__header">
            <span className="metric-card__label">Tables</span>
            <div className="metric-card__icon metric-card__icon--primary">
              <IconDatabase size={18} />
            </div>
          </div>
          <div className="metric-card__value">{tablesCount}</div>
          <div className="metric-card__subtext">Consolidated tables</div>
        </div>

        <div className="metric-card">
          <div className="metric-card__header">
            <span className="metric-card__label">Columns</span>
            <div className="metric-card__icon metric-card__icon--info">
              <IconTable size={18} />
            </div>
          </div>
          <div className="metric-card__value">{columnsCount}</div>
          <div className="metric-card__subtext">Fields across all tables</div>
        </div>

        <div className="metric-card">
          <div className="metric-card__header">
            <span className="metric-card__label">Links</span>
            <div className="metric-card__icon metric-card__icon--accent">
              <IconLink size={18} />
            </div>
          </div>
          <div className="metric-card__value">{linksCount}</div>
          <div className="metric-card__subtext">
            {sureCount} {LINK_STATUS_LABELS.sure.toLowerCase()} · {likelyCount} {LINK_STATUS_LABELS.likely.toLowerCase()} · {notSureCount} {LINK_STATUS_LABELS.not_sure.toLowerCase()} · {sameNameCount} {LINK_STATUS_LABELS.same_name.toLowerCase()}
          </div>
        </div>
      </div>
    </div>
  );
}

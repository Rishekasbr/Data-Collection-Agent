import { LINK_STATUS_DESCRIPTIONS, LINK_STATUS_LABELS } from '../utils/schemaExplorerHelpers';
import { IconLink } from './Icons';

interface LinkLegendCardProps {
  sureCount: number;
  likelyCount: number;
  notSureCount: number;
  sameNameCount: number;
  totalSameNameAvailable: number;
  weakLinksCount: number;
  showWeakLinks: boolean;
  onToggleWeakLinks: () => void;
  showSameNameLinks: boolean;
  onToggleSameNameLinks: () => void;
}

export function LinkLegendCard({
  sureCount,
  likelyCount,
  notSureCount,
  sameNameCount,
  totalSameNameAvailable,
  weakLinksCount,
  showWeakLinks,
  onToggleWeakLinks,
  showSameNameLinks,
  onToggleSameNameLinks,
}: LinkLegendCardProps) {
  return (
    <div className="explorer-card" style={{ marginBottom: 24 }}>
      <div className="explorer-header" style={{ marginBottom: 12 }}>
        <div>
          <h3 className="explorer-title">
            <IconLink size={18} className="explorer-title-icon" />
            Link legend
          </h3>
          <p className="explorer-subtitle">
            What each line colour and style in the diagram means.
          </p>
        </div>

        <div className="explorer-actions" style={{ flexWrap: 'wrap', alignItems: 'center' }}>
          {weakLinksCount > 0 && (
            <button
              type="button"
              className={`explorer-toggle-chip ${showWeakLinks ? 'explorer-toggle-chip--active' : ''}`}
              onClick={onToggleWeakLinks}
              title="Toggle weak links such as bare id-to-id matches or partial table name matches"
            >
              <span>
                {showWeakLinks
                  ? `Showing ${weakLinksCount} weak links`
                  : `${weakLinksCount} weak link${weakLinksCount === 1 ? '' : 's'} hidden · Show`}
              </span>
            </button>
          )}

          <button
            type="button"
            className={`explorer-toggle-chip ${showSameNameLinks ? 'explorer-toggle-chip--active' : ''}`}
            onClick={onToggleSameNameLinks}
            title="Show or hide links between tables that simply share a column name"
          >
            <span>
              Show same-name links ({totalSameNameAvailable})
            </span>
          </button>
        </div>
      </div>

      <div className="explorer-legend-grid">
        <div className="explorer-legend-item">
          <div className="explorer-legend-item__top">
            <span className="legend-line legend-line--confirmed" aria-hidden="true" />
            <span className="explorer-legend-item__label">{LINK_STATUS_LABELS.sure}</span>
            <span className="dataset-card__badge badge--info">{sureCount}</span>
          </div>
          <p className="explorer-legend-item__desc">
            {LINK_STATUS_DESCRIPTIONS.sure}
          </p>
        </div>

        <div className="explorer-legend-item">
          <div className="explorer-legend-item__top">
            <span className="legend-line legend-line--suggested" aria-hidden="true" />
            <span className="explorer-legend-item__label">{LINK_STATUS_LABELS.likely}</span>
            <span className="dataset-card__badge badge--purple">{likelyCount}</span>
          </div>
          <p className="explorer-legend-item__desc">
            {LINK_STATUS_DESCRIPTIONS.likely}
          </p>
        </div>

        <div className="explorer-legend-item">
          <div className="explorer-legend-item__top">
            <span className="legend-line legend-line--uncertain" aria-hidden="true" />
            <span className="explorer-legend-item__label">{LINK_STATUS_LABELS.not_sure}</span>
            <span className="dataset-card__badge badge--warning">{notSureCount}</span>
          </div>
          <p className="explorer-legend-item__desc">
            {LINK_STATUS_DESCRIPTIONS.not_sure}
          </p>
        </div>

        <div className="explorer-legend-item">
          <div className="explorer-legend-item__top">
            <span className="legend-line legend-line--uncertain" aria-hidden="true" />
            <span className="explorer-legend-item__label">{LINK_STATUS_LABELS.same_name}</span>
            <span className="dataset-card__badge badge--neutral">{sameNameCount}</span>
          </div>
          <p className="explorer-legend-item__desc">
            {LINK_STATUS_DESCRIPTIONS.same_name}
          </p>
        </div>
      </div>
    </div>
  );
}

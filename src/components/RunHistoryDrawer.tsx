import { useMemo } from 'react';
import type { SchemaRunRecord } from '../utils/supabaseClient';
import { downloadConsolidatedSchema } from '../utils/schemaDownloader';
import { normalizeConsolidatedSchema } from '../utils/schemaNormalizer';
import {
  IconClock,
  IconX,
  IconWarning,
  IconRefresh,
  IconSparkles,
  IconDownload,
  IconEye,
  IconFolder,
} from './Icons';

interface RunHistoryDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  historyRuns: SchemaRunRecord[];
  selectedRunId: string | null;
  onSelectRun: (id: string | null) => void;
  isLoading?: boolean;
  error?: string | null;
  onRetry?: () => void;
}

export function RunHistoryDrawer({
  isOpen,
  onClose,
  historyRuns,
  selectedRunId,
  onSelectRun,
  isLoading = false,
  error = null,
  onRetry,
}: RunHistoryDrawerProps) {
  // Map each run to its sequential run number (oldest = Run 001)
  const runTitles = useMemo(() => {
    const titles = new Map<string, string>();
    const successRunsAsc = [...historyRuns]
      .filter((r) => r.status === 'success')
      .sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());

    successRunsAsc.forEach((r, i) => {
      if (r.schema_name && r.schema_name.includes('— Run ')) {
        titles.set(r.id, r.schema_name);
      } else {
        titles.set(r.id, `Consolidated Schema — Run ${String(i + 1).padStart(3, '0')}`);
      }
    });
    return titles;
  }, [historyRuns]);

  if (!isOpen) return null;

  const handleDownloadHistoricalJson = (run: SchemaRunRecord) => {
    if (!run.schema_json) return;
    const title = runTitles.get(run.id) || run.schema_name || 'consolidated_schema';
    const safeName = title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '');
    const filename = `${safeName || 'consolidated_schema'}.json`;

    try {
      const normalized = normalizeConsolidatedSchema(run.schema_json);
      if (normalized && normalized.entities.length > 0) {
        downloadConsolidatedSchema(normalized, filename);
        return;
      }
    } catch {
      // Fallback
    }

    // Direct lossless JSON download
    const jsonStr = JSON.stringify(run.schema_json, null, 2);
    const blob = new Blob([jsonStr], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  return (
    <div className="history-drawer-overlay" onClick={onClose}>
      <aside className="history-drawer" onClick={(e) => e.stopPropagation()}>
        <div className="history-drawer__header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 700, fontSize: 15 }}>
            <IconClock size={16} />
            <span>Schema Generation Run History</span>
            <span
              style={{
                fontSize: 11,
                padding: '2px 7px',
                borderRadius: 12,
                background: 'var(--color-bg-secondary)',
                color: 'var(--color-text-secondary)',
                fontWeight: 600,
              }}
            >
              {historyRuns.length}
            </span>
          </div>
          <button
            type="button"
            className="modal__close"
            onClick={onClose}
            aria-label="Close run history"
          >
            <IconX size={18} />
          </button>
        </div>

        {/* Quick option to return to latest when an older run is selected */}
        {selectedRunId && (
          <div
            style={{
              padding: '10px 16px',
              backgroundColor: '#eff6ff',
              borderBottom: '1px solid #bfdbfe',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
            }}
          >
            <span style={{ fontSize: 12, color: '#1e40af', fontWeight: 500 }}>
              Viewing historical snapshot
            </span>
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              style={{ padding: '3px 10px', fontSize: 11, fontWeight: 600 }}
              onClick={() => {
                onSelectRun(null);
                onClose();
              }}
            >
              <IconSparkles size={12} />
              Return to Latest
            </button>
          </div>
        )}

        <div className="history-drawer__body">
          {/* Loading state */}
          {isLoading && (
            <div style={{ textAlign: 'center', padding: '32px 16px', color: 'var(--color-text-secondary)' }}>
              <IconRefresh size={20} className="spinning" style={{ marginBottom: 8, opacity: 0.7 }} />
              <div style={{ fontSize: 13, fontWeight: 500 }}>Loading run history...</div>
            </div>
          )}

          {/* Error state */}
          {!isLoading && error && (
            <div
              style={{
                margin: 16,
                padding: 16,
                borderRadius: 8,
                backgroundColor: '#fef2f2',
                border: '1px solid #fecaca',
                color: '#991b1b',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600, fontSize: 13 }}>
                <IconWarning size={16} />
                Failed to load history
              </div>
              <div style={{ fontSize: 12, marginTop: 4, color: '#7f1d1d' }}>{error}</div>
              {onRetry && (
                <button
                  type="button"
                  className="btn btn--secondary btn--sm"
                  style={{ marginTop: 10, fontSize: 11 }}
                  onClick={onRetry}
                >
                  <IconRefresh size={12} /> Retry
                </button>
              )}
            </div>
          )}

          {/* Empty state */}
          {!isLoading && !error && historyRuns.length === 0 && (
            <div style={{ textAlign: 'center', padding: '48px 16px', color: 'var(--color-text-tertiary)' }}>
              <IconClock size={32} style={{ opacity: 0.3, marginBottom: 12 }} />
              <div style={{ fontSize: 14, fontWeight: 600, color: 'var(--color-text-secondary)' }}>
                No schema runs recorded yet
              </div>
              <div style={{ fontSize: 12, marginTop: 4 }}>
                Submissions made from the Upload Dataset page will be recorded here automatically.
              </div>
            </div>
          )}

          {/* List of historical runs */}
          {!isLoading &&
            historyRuns.map((run, idx) => {
              const isSelected = selectedRunId === run.id || (!selectedRunId && idx === 0);
              const isFailed = run.status === 'failed';

              return (
                <div
                  key={run.id}
                  className={`history-run-card ${isSelected ? 'history-run-card--active' : ''}`}
                  onClick={() => {
                    onSelectRun(run.id);
                    onClose();
                  }}
                  style={{
                    cursor: 'pointer',
                    opacity: isFailed ? 0.8 : 1,
                    borderLeft: isSelected
                      ? '3px solid var(--color-primary)'
                      : isFailed
                      ? '3px solid #ef4444'
                      : undefined,
                  }}
                >
                  <div className="history-run-card__header">
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <span className="history-run-card__name">
                        {run.status === 'failed'
                          ? run.schema_name || 'Failed Run'
                          : runTitles.get(run.id) || run.schema_name || 'Consolidated Schema'}
                      </span>
                      {idx === 0 && (
                        <span
                          style={{
                            fontSize: 10,
                            padding: '1px 6px',
                            borderRadius: 10,
                            backgroundColor: '#e0e7ff',
                            color: '#3730a3',
                            fontWeight: 700,
                          }}
                        >
                          LATEST
                        </span>
                      )}
                    </div>
                    <span className="history-run-card__date">
                      {new Date(run.created_at).toLocaleDateString([], {
                        month: 'short',
                        day: 'numeric',
                        hour: '2-digit',
                        minute: '2-digit',
                      })}
                    </span>
                  </div>

                  {run.user_requirement && (
                    <div className="history-run-card__req">
                      &ldquo;{run.user_requirement}&rdquo;
                    </div>
                  )}

                  {run.source_dataset_names && run.source_dataset_names.length > 0 && (
                    <div
                      style={{
                        fontSize: 11,
                        color: 'var(--color-text-secondary)',
                        marginTop: 4,
                        display: 'flex',
                        alignItems: 'center',
                        gap: 4,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                      title={run.source_dataset_names.join(', ')}
                    >
                      <IconFolder size={12} style={{ color: 'var(--color-text-tertiary)', flexShrink: 0 }} />
                      <span>
                        <strong>Datasets:</strong> {run.source_dataset_names.join(', ')}
                      </span>
                    </div>
                  )}

                  {isFailed ? (
                    <div style={{ fontSize: 11, color: '#dc2626', marginTop: 4, display: 'flex', alignItems: 'center', gap: 4 }}>
                      <IconWarning size={12} />
                      {run.error_message || 'Workflow run failed'}
                    </div>
                  ) : (
                    <div className="history-run-card__stats" style={{ marginTop: 6 }}>
                      <span>{run.consolidated_entity_count} Entities</span>
                      <span>·</span>
                      <span>{run.column_count} Columns</span>
                      <span>·</span>
                      <span>{run.relationship_count} Relationships</span>
                      {run.workflow_execution_id && (
                        <>
                          <span>·</span>
                          <span style={{ fontSize: 10, background: '#f1f5f9', padding: '1px 5px', borderRadius: 4 }}>
                            ID: {run.workflow_execution_id}
                          </span>
                        </>
                      )}
                    </div>
                  )}

                  {/* Lightweight Card Action Buttons */}
                  <div
                    style={{
                      marginTop: 10,
                      paddingTop: 8,
                      borderTop: '1px solid var(--color-border-light, #f1f5f9)',
                      display: 'flex',
                      gap: 8,
                      alignItems: 'center',
                      justifyContent: 'flex-end',
                    }}
                  >
                    <button
                      type="button"
                      className="btn btn--secondary btn--sm"
                      style={{ fontSize: 11, padding: '3px 9px' }}
                      onClick={(e) => {
                        e.stopPropagation();
                        onSelectRun(run.id);
                        onClose();
                      }}
                      title="Load and view this schema snapshot in Visualisation & Explorer"
                    >
                      <IconEye size={12} />
                      {isSelected ? 'Currently Viewing' : 'View Schema'}
                    </button>
                    {Boolean(run.schema_json) && (
                      <button
                        type="button"
                        className="btn btn--secondary btn--sm"
                        style={{ fontSize: 11, padding: '3px 9px' }}
                        onClick={(e) => {
                          e.stopPropagation();
                          handleDownloadHistoricalJson(run);
                        }}
                        title="Download exact consolidated schema JSON for this execution"
                      >
                        <IconDownload size={12} />
                        Download JSON
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
        </div>
      </aside>
    </div>
  );
}

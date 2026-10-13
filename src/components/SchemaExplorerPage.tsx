import { useState, useMemo } from 'react';
import type { ConsolidatedSchema } from '../types/schema';
import { normalizeConsolidatedSchema } from '../utils/schemaNormalizer';
import { downloadConsolidatedSchema } from '../utils/schemaDownloader';
import type { SchemaRunRecord } from '../utils/supabaseClient';
import { SchemaSummaryCards } from './SchemaSummaryCards';
import { TablesColumnsExplorer } from './TablesColumnsExplorer';
import { MappingsAndUncertainties } from './MappingsAndUncertainties';
import { SourceLineageInspector } from './SourceLineageInspector';
import { RunHistoryDrawer } from './RunHistoryDrawer';
import {
  IconTable,
  IconClock,
  IconCheck,
  IconCode,
  IconX,
  IconUpload,
  IconDownload,
  IconWarning,
  IconSparkles,
} from './Icons';

interface SchemaExplorerPageProps {
  activeRawData: unknown;
  activeRequirement?: string;
  sourceDatasetNames?: string[];
  historyRuns: SchemaRunRecord[];
  selectedRunId: string | null;
  onSelectRunId: (id: string | null) => void;
  isLoadingHistory?: boolean;
  historyError?: string | null;
  onRetryLoadHistory?: () => void;
  onNavigateToUpload: () => void;
}

export function SchemaExplorerPage({
  activeRawData,
  activeRequirement,
  sourceDatasetNames = [],
  historyRuns,
  selectedRunId,
  onSelectRunId,
  isLoadingHistory = false,
  historyError = null,
  onRetryLoadHistory,
  onNavigateToUpload,
}: SchemaExplorerPageProps) {
  const [showHistoryDrawer, setShowHistoryDrawer] = useState(false);
  const [showJsonModal, setShowJsonModal] = useState(false);
  const [downloadNotification, setDownloadNotification] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);

  // Selected entity and column for cross-component focus
  const [selectedEntityName, setSelectedEntityName] = useState<string | null>(null);
  const [selectedColumnName, setSelectedColumnName] = useState<string | null>(null);

  // Normalize into canonical schema model
  const normalizedSchema: ConsolidatedSchema = useMemo(() => {
    const emptySchema: ConsolidatedSchema = {
      raw_response: null,
      received_at: new Date().toISOString(),
      entities: [],
      relationships: [],
      source_mappings: [],
      uncertainties: [],
      source_datasets: [],
      summary: {
        total_entities: 0,
        total_columns: 0,
        total_relationships: 0,
        mapped_relationships: 0,
        unresolved_relationships: 0,
        confirmed_relationships: 0,
        uncertain_relationships: 0,
        uncertain_mappings: 0,
      },
    };
    if (!activeRawData) {
      return emptySchema;
    }
    const result = normalizeConsolidatedSchema(activeRawData);
    return result || emptySchema;
  }, [activeRawData]);

  const activeRunRecord = useMemo(() => {
    if (selectedRunId) {
      return historyRuns.find((r) => r.id === selectedRunId) || null;
    }
    return historyRuns.length > 0 ? historyRuns[0] : null;
  }, [selectedRunId, historyRuns]);

  const isViewingHistorical = Boolean(selectedRunId && selectedRunId !== historyRuns[0]?.id);

  const handleDownloadSchema = () => {
    const res = downloadConsolidatedSchema(normalizedSchema);
    setDownloadNotification({
      type: res.success ? 'success' : 'error',
      message: res.success
        ? `Consolidated schema successfully downloaded as ${res.filename || 'consolidated_schema.json'}`
        : res.error || 'Failed to download schema JSON',
    });
    setTimeout(() => {
      setDownloadNotification(null);
    }, 4500);
  };

  const handleSelectEntity = (name: string) => {
    setSelectedEntityName(name);
    setSelectedColumnName(null);
  };

  const handleSelectColumn = (entityName: string, columnName: string) => {
    setSelectedEntityName(entityName);
    setSelectedColumnName(columnName);
  };

  const hasSchema = normalizedSchema.entities.length > 0;

  if (!hasSchema) {
    return (
      <div className="visualisation-page" id="schema-explorer-page">
        <header className="visualisation-header-bar">
          <div>
            <h1 className="visualisation-title">
              <IconTable size={20} className="visualisation-title-icon" />
              Schema Explorer
            </h1>
            <p className="visualisation-subtitle">
              Inspect consolidated entities, columns, relationship mappings, and source lineage.
            </p>
          </div>
          <div className="visualisation-header-bar__actions">
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              onClick={() => setShowHistoryDrawer(true)}
              id="btn-toggle-explorer-history"
            >
              <IconClock size={14} />
              Run History ({historyRuns.length})
            </button>
          </div>
        </header>

        <div className="visualisation-empty-container">
          <div className="visualisation-empty-card">
            <div className="visualisation-empty-icon">
              <IconTable size={36} />
            </div>
            <h2 className="visualisation-empty-title">No Schema Generated Yet</h2>
            <p className="visualisation-empty-desc">
              Upload datasets or select historical runs to explore tables, columns, and lineage mappings.
            </p>
            <div style={{ display: 'flex', gap: 12, justifyContent: 'center' }}>
              <button
                type="button"
                className="btn btn--primary"
                onClick={onNavigateToUpload}
                id="btn-explorer-go-upload"
              >
                <IconUpload size={16} />
                Go to Upload Dataset
              </button>
              {historyRuns.length > 0 && (
                <button
                  type="button"
                  className="btn btn--secondary"
                  onClick={() => setShowHistoryDrawer(true)}
                >
                  <IconClock size={16} />
                  View Past Runs ({historyRuns.length})
                </button>
              )}
            </div>
          </div>
        </div>

        <RunHistoryDrawer
          isOpen={showHistoryDrawer}
          onClose={() => setShowHistoryDrawer(false)}
          historyRuns={historyRuns}
          selectedRunId={selectedRunId}
          onSelectRun={onSelectRunId}
          isLoading={isLoadingHistory}
          error={historyError}
          onRetry={onRetryLoadHistory}
        />
      </div>
    );
  }

  return (
    <div className="visualisation-page" id="schema-explorer-page">
      {/* ─── Header & Action Toolbar ─── */}
      <header className="visualisation-header-bar">
        <div className="visualisation-header-bar__left">
          <div className="page-breadcrumb">Schema Generation Agent / Schema Explorer</div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <h1 className="visualisation-title">
              <IconTable size={20} className="visualisation-title-icon" />
              Schema Explorer
            </h1>
            <span className="live-status-pill">
              <IconCheck size={11} /> Consolidated Schema Ready
            </span>
            {(activeRequirement || activeRunRecord?.user_requirement) && (
              <span className="requirement-pill">
                Req: &ldquo;{activeRequirement || activeRunRecord?.user_requirement}&rdquo;
              </span>
            )}
          </div>
        </div>

        <div className="visualisation-header-bar__actions">
          <button
            type="button"
            className="btn btn--primary btn--sm"
            onClick={handleDownloadSchema}
            id="btn-download-schema-json-explorer"
            title="Download complete consolidated schema as JSON"
          >
            <IconDownload size={14} />
            Download Schema JSON
          </button>

          <button
            type="button"
            className="btn btn--secondary btn--sm"
            onClick={() => setShowJsonModal(true)}
            id="btn-view-schema-json-explorer"
          >
            <IconCode size={14} />
            View Raw JSON
          </button>

          <button
            type="button"
            className={`btn ${showHistoryDrawer ? 'btn--primary' : 'btn--secondary'} btn--sm`}
            onClick={() => setShowHistoryDrawer(!showHistoryDrawer)}
            id="btn-toggle-explorer-history"
          >
            <IconClock size={14} />
            Run History ({historyRuns.length})
          </button>
        </div>
      </header>

      {/* Historical Snapshot Banner */}
      {isViewingHistorical && activeRunRecord && (
        <div
          style={{
            margin: '12px 24px 0',
            padding: '10px 16px',
            backgroundColor: '#eff6ff',
            border: '1px solid #bfdbfe',
            borderRadius: 8,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: 10,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, color: '#1e40af' }}>
            <IconClock size={16} />
            <span>
              Viewing Historical Run: <strong>{activeRunRecord.schema_name}</strong> (
              {new Date(activeRunRecord.created_at).toLocaleString([], {
                month: 'short',
                day: 'numeric',
                hour: '2-digit',
                minute: '2-digit',
              })}
              )
            </span>
          </div>
          <button
            type="button"
            className="btn btn--secondary btn--sm"
            onClick={() => onSelectRunId(null)}
            style={{ fontSize: 12, padding: '4px 12px' }}
          >
            <IconSparkles size={13} />
            Return to Latest Run
          </button>
        </div>
      )}

      {/* Download notification */}
      {downloadNotification && (
        <div
          className={`info-banner ${
            downloadNotification.type === 'success' ? 'info-banner--success' : 'info-banner--warning'
          }`}
          style={{ margin: '12px 24px 0' }}
        >
          {downloadNotification.type === 'success' ? (
            <IconCheck className="info-banner__icon" size={16} />
          ) : (
            <IconWarning className="info-banner__icon" size={16} />
          )}
          <span style={{ fontSize: 13, fontWeight: 500 }}>{downloadNotification.message}</span>
        </div>
      )}

      {/* ─── Explorer Workspace ─── */}
      <div className="visualisation-content-wrapper">
        {/* Schema Overview Cards */}
        <div style={{ marginBottom: 20 }}>
          <SchemaSummaryCards summary={normalizedSchema.summary} />
        </div>

        {/* Tables & Columns Explorer */}
        <div style={{ marginBottom: 24 }}>
          <TablesColumnsExplorer
            entities={normalizedSchema.entities}
            sourceDatasets={sourceDatasetNames}
            selectedEntityName={selectedEntityName}
            selectedColumnName={selectedColumnName}
            onSelectEntity={handleSelectEntity}
            onSelectColumn={handleSelectColumn}
          />
        </div>

        {/* Relationships Details & Uncertainty Cards */}
        <div style={{ marginBottom: 24 }}>
          <MappingsAndUncertainties
            relationships={normalizedSchema.relationships}
            uncertainties={normalizedSchema.uncertainties}
            sourceMappings={normalizedSchema.source_mappings}
          />
        </div>

        {/* Source Lineage Inspection */}
        <div style={{ marginBottom: 32 }}>
          <SourceLineageInspector
            entities={normalizedSchema.entities}
            selectedEntityName={selectedEntityName}
            selectedColumnName={selectedColumnName}
            onSelectEntity={handleSelectEntity}
            onSelectColumn={handleSelectColumn}
          />
        </div>
      </div>

      {/* Run History Drawer */}
      <RunHistoryDrawer
        isOpen={showHistoryDrawer}
        onClose={() => setShowHistoryDrawer(false)}
        historyRuns={historyRuns}
        selectedRunId={selectedRunId}
        onSelectRun={onSelectRunId}
        isLoading={isLoadingHistory}
        error={historyError}
        onRetry={onRetryLoadHistory}
      />

      {/* Raw Response JSON Modal */}
      {showJsonModal && (
        <div className="modal-overlay" onClick={() => setShowJsonModal(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()} style={{ maxWidth: '840px', width: '90%' }}>
            <div className="modal__header">
              <span className="modal__title">
                <IconCode size={16} style={{ display: 'inline', verticalAlign: 'middle', marginRight: 6 }} />
                Schema Workflow Response JSON
              </span>
              <button className="modal__close" onClick={() => setShowJsonModal(false)}>
                <IconX size={18} />
              </button>
            </div>
            <div className="modal__body">
              <pre className="json-preview" style={{ maxHeight: '60vh' }}>
                {JSON.stringify(activeRawData, null, 2)}
              </pre>
            </div>
            <div className="modal__footer">
              <button
                type="button"
                className="btn btn--secondary btn--sm"
                onClick={() => {
                  navigator.clipboard.writeText(JSON.stringify(activeRawData, null, 2));
                }}
              >
                Copy to Clipboard
              </button>
              <button
                type="button"
                className="btn btn--secondary btn--sm"
                onClick={() => setShowJsonModal(false)}
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

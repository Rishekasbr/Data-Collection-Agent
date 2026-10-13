import { useState, useMemo } from 'react';
import type { ConsolidatedSchema } from '../types/schema';
import { normalizeConsolidatedSchema } from '../utils/schemaNormalizer';
import { downloadConsolidatedSchema } from '../utils/schemaDownloader';
import type { SchemaRunRecord } from '../utils/supabaseClient';
import { SchemaDiagram } from './SchemaDiagram';
import { RunHistoryDrawer } from './RunHistoryDrawer';
import {
  IconLayers,
  IconClock,
  IconCheck,
  IconCode,
  IconX,
  IconUpload,
  IconDownload,
  IconWarning,
  IconSparkles,
} from './Icons';

interface SchemaVisualisationPageProps {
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

export function SchemaVisualisationPage({
  activeRawData,
  activeRequirement,
  sourceDatasetNames: _sourceDatasetNames = [],
  historyRuns,
  selectedRunId,
  onSelectRunId,
  isLoadingHistory = false,
  historyError = null,
  onRetryLoadHistory,
  onNavigateToUpload,
}: SchemaVisualisationPageProps) {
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
      <div className="visualisation-page" id="schema-visualisation-page">
        <header className="visualisation-header-bar">
          <div>
            <h1 className="visualisation-title">
              <IconLayers size={20} className="visualisation-title-icon" />
              Visualisation
            </h1>
            <p className="visualisation-subtitle">
              Interactive ER diagram of consolidated schema tables and relationships.
            </p>
          </div>
          <div className="visualisation-header-bar__actions">
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              onClick={() => setShowHistoryDrawer(true)}
              id="btn-toggle-run-history"
            >
              <IconClock size={14} />
              Run History ({historyRuns.length})
            </button>
          </div>
        </header>

        <div className="visualisation-empty-container">
          <div className="visualisation-empty-card">
            <div className="visualisation-empty-icon">
              <IconLayers size={36} />
            </div>
            <h2 className="visualisation-empty-title">No Schema to Visualise</h2>
            <p className="visualisation-empty-desc">
              Submit datasets in the Upload Dataset section or choose a previous run from the history to view the ER diagram.
            </p>
            <div style={{ display: 'flex', gap: 12, justifyContent: 'center' }}>
              <button
                type="button"
                className="btn btn--primary"
                onClick={onNavigateToUpload}
                id="btn-vis-go-upload"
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
    <div className="visualisation-page" id="schema-visualisation-page" style={{ height: '100%', display: 'flex', flexDirection: 'column' }}>
      {/* ─── Header & Action Toolbar ─── */}
      <header className="visualisation-header-bar">
        <div className="visualisation-header-bar__left">
          <div className="page-breadcrumb">Schema Generation Agent / Visualisation</div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <h1 className="visualisation-title">
              <IconLayers size={20} className="visualisation-title-icon" />
              Visualisation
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
            id="btn-download-schema-json"
            title="Download complete consolidated schema as JSON"
          >
            <IconDownload size={14} />
            Download Schema JSON
          </button>

          <button
            type="button"
            className="btn btn--secondary btn--sm"
            onClick={() => setShowJsonModal(true)}
            id="btn-view-schema-json"
          >
            <IconCode size={14} />
            View Raw JSON
          </button>

          <button
            type="button"
            className={`btn ${showHistoryDrawer ? 'btn--primary' : 'btn--secondary'} btn--sm`}
            onClick={() => setShowHistoryDrawer(!showHistoryDrawer)}
            id="btn-toggle-run-history"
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

      {/* Download feedback notification */}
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

      {/* ─── Main Visualisation Workspace: Dedicated Full-Page ER Diagram ─── */}
      <div
        className="visualisation-content-wrapper"
        style={{
          flex: 1,
          display: 'flex',
          flexDirection: 'column',
          paddingBottom: 24,
        }}
      >
        <div
          className="diagram-container-card"
          style={{
            flex: 1,
            display: 'flex',
            flexDirection: 'column',
            minHeight: 'calc(100vh - 240px)',
          }}
        >
          <div className="diagram-card-header">
            <div className="diagram-card-title">
              <IconLayers size={16} />
              <span>Full-Page Consolidated ER Diagram</span>
            </div>
            <span className="diagram-card-sub">
              Drag nodes to rearrange · Scroll or trackpad to pan · Pinch or Ctrl+Scroll to zoom · Click relationship connectors for evidence
            </span>
          </div>

          <div style={{ flex: 1, position: 'relative' }}>
            <SchemaDiagram
              entities={normalizedSchema.entities}
              relationships={normalizedSchema.relationships}
              selectedEntityName={selectedEntityName}
              selectedColumnName={selectedColumnName}
              onSelectEntity={handleSelectEntity}
              onSelectColumn={handleSelectColumn}
            />
          </div>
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

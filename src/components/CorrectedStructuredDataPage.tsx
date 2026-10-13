import { useState, useMemo, useEffect, useCallback } from 'react';
import type { UtosConsolidatedResult, UtosValidationReport } from '../types/utos';
import {
  loadUtosJob,
  getInMemoryUtosJob,
  downloadTableCsv,
  downloadConsolidatedZip,
} from '../utils/utosProcessor';
import {
  IconTable,
  IconSparkles,
  IconCheck,
  IconWarning,
  IconDownload,
  IconRefresh,
  IconSearch,
  IconKey,
  IconLink,
  IconInfo,
  IconCode,
  IconX,
  IconDatabase,
} from './Icons';

interface CorrectedStructuredDataPageProps {
  onNavigateToUtos?: () => void;
}

export function CorrectedStructuredDataPage({
  onNavigateToUtos,
}: CorrectedStructuredDataPageProps) {
  // Load active job from memory cache or persisted storage
  const [job, setJob] = useState<UtosConsolidatedResult | null>(() => {
    return getInMemoryUtosJob() || loadUtosJob();
  });

  // Cached consolidated schema (for exact target table and column order validation)
  const [cachedSchema, setCachedSchema] = useState<Record<string, unknown> | null>(() => {
    try {
      const raw = sessionStorage.getItem('utos_cached_schema');
      if (raw) return JSON.parse(raw);
    } catch {
      // Ignored
    }
    return null;
  });

  const [selectedTable, setSelectedTable] = useState<string>('');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [currentPage, setCurrentPage] = useState<number>(1);
  const [pageSize, setPageSize] = useState<number>(100);
  const [showValidationIssues, setShowValidationIssues] = useState<boolean>(false);
  const [issueFilter, setIssueFilter] = useState<'all' | 'unresolved' | 'duplicate' | 'referential'>('all');
  const [showJsonModal, setShowJsonModal] = useState<boolean>(false);

  // Refresh job data from storage
  const handleRefresh = useCallback(() => {
    const refreshed = getInMemoryUtosJob() || loadUtosJob();
    setJob(refreshed);
    try {
      const raw = sessionStorage.getItem('utos_cached_schema');
      if (raw) setCachedSchema(JSON.parse(raw));
    } catch {
      // Ignored
    }
  }, []);

  // Listen for storage events or window focus to keep synchronized
  useEffect(() => {
    const onFocus = () => handleRefresh();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [handleRefresh]);

  // List of available target tables from consolidated data
  const availableTables = useMemo(() => {
    if (!job?.tablesData) return [];
    return Object.keys(job.tablesData);
  }, [job]);

  // Auto-select first table if none selected or if previous selection is invalid
  useEffect(() => {
    if (availableTables.length > 0 && (!selectedTable || !availableTables.includes(selectedTable))) {
      setSelectedTable(availableTables[0]);
      setCurrentPage(1);
    }
  }, [availableTables, selectedTable]);

  // Reset pagination on table or search change
  const handleTableSelect = (tbl: string) => {
    setSelectedTable(tbl);
    setCurrentPage(1);
    setSearchQuery('');
  };

  const handleSearchChange = (q: string) => {
    setSearchQuery(q);
    setCurrentPage(1);
  };

  // Extract schema entity column definitions in exact schema-defined order
  const schemaEntity = useMemo(() => {
    if (!cachedSchema || !selectedTable) return null;
    if (Array.isArray(cachedSchema.entities)) {
      return (cachedSchema.entities as Array<Record<string, unknown>>).find(
        (e) => String(e.name || e.table_name).toLowerCase() === selectedTable.toLowerCase()
      );
    }
    return null;
  }, [cachedSchema, selectedTable]);

  // Determine exact schema-defined column order
  const tableColumns = useMemo(() => {
    if (!selectedTable || !job?.tablesData[selectedTable]) return [];
    const records = job.tablesData[selectedTable];

    // 1. If schema definition exists, extract exact schema-defined columns and order
    if (schemaEntity && Array.isArray(schemaEntity.columns)) {
      const schemaCols = (schemaEntity.columns as Array<Record<string, unknown>>).map((c) =>
        String(c.name || c.column_name)
      );

      // Append any extra fields if present in records
      const recordColSet = new Set<string>();
      if (records.length > 0) {
        Object.keys(records[0]).forEach((k) => recordColSet.add(k));
      }
      const schemaColSet = new Set(schemaCols);
      const extraCols = Array.from(recordColSet).filter((k) => !schemaColSet.has(k));

      return [...schemaCols, ...extraCols];
    }

    // 2. Fallback to record keys
    if (records.length > 0) {
      return Object.keys(records[0]);
    }

    return [];
  }, [selectedTable, job, schemaEntity]);

  // Column metadata map (primary key, foreign key, type)
  const columnMetadataMap = useMemo(() => {
    const map = new Map<string, { isPrimary?: boolean; isForeign?: boolean; type?: string }>();
    if (schemaEntity && Array.isArray(schemaEntity.columns)) {
      (schemaEntity.columns as Array<Record<string, unknown>>).forEach((c) => {
        const colName = String(c.name || c.column_name);
        map.set(colName, {
          isPrimary: Boolean(c.is_primary || c.isPrimary || c.primary_key),
          isForeign: Boolean(c.is_foreign || c.isForeign || c.foreign_key),
          type: String(c.data_type || c.type || ''),
        });
      });
    }
    return map;
  }, [schemaEntity]);

  // Filtered records for selected table
  const allTableRecords = useMemo(() => {
    if (!selectedTable || !job?.tablesData[selectedTable]) return [];
    const recs = job.tablesData[selectedTable];
    if (!searchQuery.trim()) return recs;

    const lowerQ = searchQuery.toLowerCase().trim();
    return recs.filter((row) =>
      Object.values(row).some((val) =>
        val !== null && val !== undefined && String(val).toLowerCase().includes(lowerQ)
      )
    );
  }, [selectedTable, job, searchQuery]);

  // Total records count for the selected table
  const totalTableRecordCount = useMemo(() => {
    if (!selectedTable || !job?.tablesData[selectedTable]) return 0;
    return job.tablesData[selectedTable].length;
  }, [selectedTable, job]);

  // Pagination calculation
  const totalPages = Math.max(1, Math.ceil(allTableRecords.length / pageSize));
  const safePage = Math.min(currentPage, totalPages);
  const startIndex = (safePage - 1) * pageSize;
  const endIndex = Math.min(startIndex + pageSize, allTableRecords.length);
  const displayedRows = useMemo(() => {
    return allTableRecords.slice(startIndex, endIndex);
  }, [allTableRecords, startIndex, endIndex]);

  // Validation issues for selected table or all tables
  const filteredIssues = useMemo(() => {
    if (!job?.validationReport?.entityReports) return [];
    const list: Array<{ entity: string; issue: string }> = [];

    job.validationReport.entityReports.forEach((report) => {
      if (selectedTable && report.entityName !== selectedTable) return;
      report.issues.forEach((iss) => {
        if (issueFilter === 'unresolved' && !iss.toLowerCase().includes('null') && !iss.toLowerCase().includes('unresolved')) return;
        if (issueFilter === 'duplicate' && !iss.toLowerCase().includes('duplicate') && !iss.toLowerCase().includes('primary key')) return;
        if (issueFilter === 'referential' && !iss.toLowerCase().includes('referential') && !iss.toLowerCase().includes('foreign key')) return;
        list.push({ entity: report.entityName, issue: iss });
      });
    });

    return list;
  }, [job, selectedTable, issueFilter]);

  // Key metrics calculation
  const expectedCount = job?.totalSourceRecords || 0;
  const submittedCount = job?.submittedRecordCount || job?.totalSourceRecords || 0;
  const returnedCount = job?.returnedRecordCount || job?.totalTargetRecords || 0;
  const isPartial = job?.status === 'partial' || (expectedCount > 0 && returnedCount < expectedCount);
  const validRecordsCount = job?.validationReport?.totalValidRecords || returnedCount;
  const unresolvedNullsCount = job?.validationReport?.totalUnresolvedNulls || 0;
  const inferredValuesCount = job?.validationReport?.totalInferredValues || 0;
  const refViolations = job?.validationReport?.referentialIntegrityViolations || 0;
  const dupKeys = job?.validationReport?.duplicateKeysCount || 0;

  // If no job data exists, show an empty state
  if (!job || Object.keys(job.tablesData || {}).length === 0) {
    return (
      <div className="utos-page" style={{ padding: '2rem 2.5rem', maxWidth: '1440px', margin: '0 auto' }}>
        <div className="card" style={{ padding: '3.5rem 2rem', textAlign: 'center', background: 'var(--color-bg-surface)' }}>
          <div
            style={{
              width: '64px',
              height: '64px',
              borderRadius: '16px',
              background: 'var(--color-primary-bg, rgba(59, 130, 246, 0.1))',
              color: 'var(--color-primary)',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              marginBottom: '1.25rem',
            }}
          >
            <IconTable size={32} />
          </div>
          <h2 style={{ fontSize: '1.5rem', fontWeight: 600, color: 'var(--color-text-main)', marginBottom: '0.5rem' }}>
            No Corrected Structured Data Available Yet
          </h2>
          <p
            style={{
              maxWidth: '560px',
              margin: '0 auto 2rem auto',
              color: 'var(--color-text-muted)',
              fontSize: '0.95rem',
              lineHeight: 1.6,
            }}
          >
            The SNS Workbench webhook processes actual source records according to the consolidated schema and returns
            verified structured tables. Run the U-to-S Dataset Generation Agent to submit and process your dataset.
          </p>
          <div style={{ display: 'flex', gap: '1rem', justifyContent: 'center' }}>
            {onNavigateToUtos && (
              <button
                type="button"
                className="btn btn--primary"
                onClick={onNavigateToUtos}
                id="btn-goto-utos-agent"
                style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', padding: '0.75rem 1.5rem' }}
              >
                <IconSparkles size={16} />
                <span>Go to U-to-S Dataset Generation Agent &rarr;</span>
              </button>
            )}
            <button
              type="button"
              className="btn btn--secondary"
              onClick={handleRefresh}
              style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}
            >
              <IconRefresh size={16} />
              <span>Refresh Results</span>
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="utos-page" style={{ padding: '1.75rem 2.25rem', maxWidth: '1560px', margin: '0 auto' }}>
      {/* ─── 1. Header & Quick Actions ─── */}
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'flex-start',
          marginBottom: '1.5rem',
          flexWrap: 'wrap',
          gap: '1rem',
        }}
      >
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '4px' }}>
            <span
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                width: '32px',
                height: '32px',
                borderRadius: '8px',
                background: 'rgba(59, 130, 246, 0.12)',
                color: 'var(--color-primary)',
              }}
            >
              <IconTable size={18} />
            </span>
            <h1 style={{ fontSize: '1.6rem', fontWeight: 700, margin: 0, color: 'var(--color-text-main)' }}>
              Corrected Structured Data
            </h1>
            <span
              className={`badge ${
                job.status === 'completed'
                  ? 'badge--success'
                  : isPartial
                  ? 'badge--warning'
                  : 'badge--primary'
              }`}
              style={{ textTransform: 'uppercase', letterSpacing: '0.05em', fontSize: '0.75rem' }}
            >
              {job.status === 'completed' ? 'Verified Complete' : isPartial ? 'Partial Results' : job.status}
            </span>
          </div>
          <p style={{ margin: 0, color: 'var(--color-text-muted)', fontSize: '0.9rem' }}>
            Structured, schema-aligned target tables returned by the SNS Workbench workflow. Grouped by schema target entities.
          </p>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          <button
            type="button"
            className="btn btn--secondary btn--sm"
            onClick={handleRefresh}
            title="Reload verified data from active storage"
            id="btn-refresh-corrected-data"
            style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}
          >
            <IconRefresh size={14} />
            <span>Refresh</span>
          </button>

          <button
            type="button"
            className="btn btn--secondary btn--sm"
            onClick={() => setShowJsonModal(true)}
            title="Inspect validation report and execution metadata"
            style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}
          >
            <IconCode size={14} />
            <span>Report JSON</span>
          </button>

          {selectedTable && job.tablesData[selectedTable] && (
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              onClick={() => downloadTableCsv(selectedTable, job.tablesData[selectedTable])}
              title={`Download ${selectedTable}.csv`}
              id="btn-download-selected-table-csv"
              style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}
            >
              <IconDownload size={14} />
              <span>Download {selectedTable}.csv</span>
            </button>
          )}

          <button
            type="button"
            className="btn btn--primary btn--sm"
            onClick={() => downloadConsolidatedZip(job)}
            title="Download all tables and reports as ZIP archive"
            id="btn-download-all-zip"
            style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}
          >
            <IconDownload size={14} />
            <span>Download All (ZIP)</span>
          </button>
        </div>
      </div>

      {/* ─── 2. Partial Dataset Warning (if applicable) ─── */}
      {isPartial && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '12px',
            background: 'rgba(245, 158, 11, 0.1)',
            border: '1px solid rgba(245, 158, 11, 0.3)',
            borderRadius: '10px',
            padding: '12px 16px',
            marginBottom: '1.25rem',
            color: '#b45309',
            fontSize: '0.9rem',
          }}
        >
          <IconWarning size={20} style={{ flexShrink: 0 }} />
          <div>
            <strong>Partial Result Notice:</strong> The workflow returned {returnedCount.toLocaleString()} records out of{' '}
            {expectedCount.toLocaleString()} expected source records. No fake records have been fabricated; all actual returned
            records are displayed below.
          </div>
        </div>
      )}

      {/* ─── 3. Execution & Validation Metrics Bar ─── */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
          gap: '12px',
          marginBottom: '1.5rem',
        }}
      >
        <div className="card" style={{ padding: '12px 16px' }}>
          <div style={{ fontSize: '0.75rem', textTransform: 'uppercase', color: 'var(--color-text-muted)', fontWeight: 600 }}>
            Submitted Records
          </div>
          <div style={{ fontSize: '1.4rem', fontWeight: 700, color: 'var(--color-text-main)', marginTop: '4px' }}>
            {submittedCount.toLocaleString()}
          </div>
          <div style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)', marginTop: '2px' }}>
            Actual source records sent
          </div>
        </div>

        <div className="card" style={{ padding: '12px 16px' }}>
          <div style={{ fontSize: '0.75rem', textTransform: 'uppercase', color: 'var(--color-text-muted)', fontWeight: 600 }}>
            Returned Records
          </div>
          <div
            style={{
              fontSize: '1.4rem',
              fontWeight: 700,
              color: returnedCount === submittedCount ? 'var(--color-success, #10b981)' : '#f59e0b',
              marginTop: '4px',
            }}
          >
            {returnedCount.toLocaleString()}
          </div>
          <div style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)', marginTop: '2px' }}>
            {returnedCount === submittedCount ? '100% accounted for' : `${((returnedCount / (submittedCount || 1)) * 100).toFixed(1)}% returned`}
          </div>
        </div>

        <div className="card" style={{ padding: '12px 16px' }}>
          <div style={{ fontSize: '0.75rem', textTransform: 'uppercase', color: 'var(--color-text-muted)', fontWeight: 600 }}>
            Valid Records
          </div>
          <div style={{ fontSize: '1.4rem', fontWeight: 700, color: 'var(--color-text-main)', marginTop: '4px' }}>
            {validRecordsCount.toLocaleString()}
          </div>
          <div style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)', marginTop: '2px' }}>
            Without unresolved errors
          </div>
        </div>

        <div className="card" style={{ padding: '12px 16px' }}>
          <div style={{ fontSize: '0.75rem', textTransform: 'uppercase', color: 'var(--color-text-muted)', fontWeight: 600 }}>
            Unresolved Nulls
          </div>
          <div
            style={{
              fontSize: '1.4rem',
              fontWeight: 700,
              color: unresolvedNullsCount > 0 ? '#f59e0b' : 'var(--color-text-main)',
              marginTop: '4px',
            }}
          >
            {unresolvedNullsCount.toLocaleString()}
          </div>
          <div style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)', marginTop: '2px' }}>
            Flagged, not fabricated
          </div>
        </div>

        <div className="card" style={{ padding: '12px 16px' }}>
          <div style={{ fontSize: '0.75rem', textTransform: 'uppercase', color: 'var(--color-text-muted)', fontWeight: 600 }}>
            Inferred Values
          </div>
          <div style={{ fontSize: '1.4rem', fontWeight: 700, color: 'var(--color-text-main)', marginTop: '4px' }}>
            {inferredValuesCount.toLocaleString()}
          </div>
          <div style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)', marginTop: '2px' }}>
            Deterministic derivations
          </div>
        </div>

        <div className="card" style={{ padding: '12px 16px' }}>
          <div style={{ fontSize: '0.75rem', textTransform: 'uppercase', color: 'var(--color-text-muted)', fontWeight: 600 }}>
            Referential Status
          </div>
          <div
            style={{
              fontSize: '1.1rem',
              fontWeight: 700,
              color: refViolations === 0 ? 'var(--color-success, #10b981)' : '#ef4444',
              marginTop: '8px',
            }}
          >
            {refViolations === 0 ? 'Consistent (0 errors)' : `${refViolations} violations`}
          </div>
          <div style={{ fontSize: '0.75rem', color: 'var(--color-text-muted)', marginTop: '2px' }}>
            {dupKeys > 0 ? `${dupKeys} duplicate keys` : 'No duplicate keys'}
          </div>
        </div>
      </div>

      {/* ─── 4. Target Table Entity Tabs ─── */}
      <div style={{ marginBottom: '1rem' }}>
        <div style={{ fontSize: '0.8rem', fontWeight: 600, color: 'var(--color-text-muted)', marginBottom: '8px' }}>
          CONSOLIDATED SCHEMA TARGET ENTITIES:
        </div>
        <div
          style={{
            display: 'flex',
            gap: '8px',
            overflowX: 'auto',
            paddingBottom: '4px',
          }}
        >
          {availableTables.map((tbl) => {
            const count = job.tablesData[tbl]?.length || 0;
            const isSelected = tbl === selectedTable;
            return (
              <button
                key={tbl}
                type="button"
                onClick={() => handleTableSelect(tbl)}
                id={`tab-table-${tbl}`}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '8px',
                  padding: '8px 14px',
                  borderRadius: '8px',
                  border: isSelected ? '1px solid var(--color-primary)' : '1px solid var(--color-border)',
                  background: isSelected ? 'var(--color-primary-bg, rgba(59, 130, 246, 0.1))' : 'var(--color-bg-surface)',
                  color: isSelected ? 'var(--color-primary)' : 'var(--color-text-main)',
                  fontWeight: isSelected ? 600 : 500,
                  fontSize: '0.88rem',
                  cursor: 'pointer',
                  whiteSpace: 'nowrap',
                  transition: 'all 0.15s ease',
                }}
              >
                <IconTable size={14} />
                <span>{tbl}</span>
                <span
                  style={{
                    fontSize: '0.75rem',
                    padding: '2px 6px',
                    borderRadius: '10px',
                    background: isSelected ? 'var(--color-primary)' : 'var(--color-bg-subtle, rgba(0,0,0,0.06))',
                    color: isSelected ? '#ffffff' : 'var(--color-text-muted)',
                    fontWeight: 600,
                  }}
                >
                  {count.toLocaleString()}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {/* ─── 5. Table Toolbar & Record Count Clarification ─── */}
      <div
        className="card"
        style={{
          borderBottomLeftRadius: 0,
          borderBottomRightRadius: 0,
          borderBottom: 'none',
          padding: '12px 18px',
          background: 'var(--color-bg-surface)',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: '12px',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '14px', flexWrap: 'wrap' }}>
          {/* Search filter input */}
          <div style={{ position: 'relative', width: '260px' }}>
            <span
              style={{
                position: 'absolute',
                left: '10px',
                top: '50%',
                transform: 'translateY(-50%)',
                color: 'var(--color-text-muted)',
                pointerEvents: 'none',
              }}
            >
              <IconSearch size={14} />
            </span>
            <input
              type="text"
              placeholder={`Search ${selectedTable}...`}
              value={searchQuery}
              onChange={(e) => handleSearchChange(e.target.value)}
              style={{
                width: '100%',
                padding: '6px 10px 6px 30px',
                borderRadius: '6px',
                border: '1px solid var(--color-border)',
                background: 'var(--color-bg-main)',
                color: 'var(--color-text-main)',
                fontSize: '0.85rem',
              }}
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => handleSearchChange('')}
                style={{
                  position: 'absolute',
                  right: '8px',
                  top: '50%',
                  transform: 'translateY(-50%)',
                  background: 'none',
                  border: 'none',
                  color: 'var(--color-text-muted)',
                  cursor: 'pointer',
                  padding: 2,
                }}
              >
                <IconX size={12} />
              </button>
            )}
          </div>

          {/* Record count summary: strictly distinguishing total returned from current page */}
          <div style={{ fontSize: '0.88rem', color: 'var(--color-text-main)' }}>
            Showing{' '}
            <strong>
              {allTableRecords.length > 0 ? (startIndex + 1).toLocaleString() : 0}–
              {endIndex.toLocaleString()}
            </strong>{' '}
            of <strong>{totalTableRecordCount.toLocaleString()}</strong> actual returned records
            {searchQuery && ` (filtered from ${totalTableRecordCount.toLocaleString()})`}
          </div>
        </div>

        {/* Pagination controls & Page Size */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '0.82rem', color: 'var(--color-text-muted)' }}>
            <span>Rows:</span>
            <select
              value={pageSize}
              onChange={(e) => {
                setPageSize(Number(e.target.value));
                setCurrentPage(1);
              }}
              style={{
                padding: '4px 8px',
                borderRadius: '6px',
                border: '1px solid var(--color-border)',
                background: 'var(--color-bg-main)',
                color: 'var(--color-text-main)',
                fontSize: '0.82rem',
              }}
            >
              <option value={50}>50</option>
              <option value={100}>100 (Default)</option>
              <option value={200}>200</option>
              <option value={500}>500</option>
            </select>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              disabled={safePage <= 1}
              onClick={() => setCurrentPage(1)}
              title="First Page"
              style={{ padding: '4px 8px', minWidth: '32px' }}
            >
              &laquo;
            </button>
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              disabled={safePage <= 1}
              onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
              title="Previous Page"
              style={{ padding: '4px 8px', minWidth: '32px' }}
            >
              &lsaquo;
            </button>
            <span style={{ fontSize: '0.85rem', padding: '0 8px', color: 'var(--color-text-main)', fontWeight: 600 }}>
              Page {safePage} of {totalPages}
            </span>
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              disabled={safePage >= totalPages}
              onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
              title="Next Page"
              style={{ padding: '4px 8px', minWidth: '32px' }}
            >
              &rsaquo;
            </button>
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              disabled={safePage >= totalPages}
              onClick={() => setCurrentPage(totalPages)}
              title="Last Page"
              style={{ padding: '4px 8px', minWidth: '32px' }}
            >
              &raquo;
            </button>
          </div>
        </div>
      </div>

      {/* ─── 6. Schema-Compliant Data Table ─── */}
      <div
        className="card"
        style={{
          borderTopLeftRadius: 0,
          borderTopRightRadius: 0,
          padding: 0,
          overflow: 'hidden',
          marginBottom: '1.5rem',
        }}
      >
        <div style={{ overflowX: 'auto', maxHeight: '680px' }}>
          <table
            className="table"
            style={{
              width: '100%',
              borderCollapse: 'collapse',
              fontSize: '0.85rem',
              textAlign: 'left',
            }}
          >
            <thead>
              <tr style={{ background: 'var(--color-bg-subtle, rgba(0,0,0,0.03))', borderBottom: '1px solid var(--color-border)' }}>
                <th
                  style={{
                    padding: '10px 14px',
                    width: '60px',
                    fontWeight: 600,
                    color: 'var(--color-text-muted)',
                    position: 'sticky',
                    top: 0,
                    background: 'var(--color-bg-surface)',
                    zIndex: 2,
                  }}
                >
                  #
                </th>
                {tableColumns.map((col) => {
                  const meta = columnMetadataMap.get(col);
                  return (
                    <th
                      key={col}
                      style={{
                        padding: '10px 14px',
                        fontWeight: 600,
                        color: 'var(--color-text-main)',
                        whiteSpace: 'nowrap',
                        position: 'sticky',
                        top: 0,
                        background: 'var(--color-bg-surface)',
                        zIndex: 2,
                        borderBottom: '1px solid var(--color-border)',
                      }}
                    >
                      <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                        <span>{col}</span>
                        {meta?.isPrimary && (
                          <span title="Primary Key" style={{ color: 'var(--color-primary)' }}>
                            <IconKey size={12} />
                          </span>
                        )}
                        {meta?.isForeign && (
                          <span title="Foreign Key" style={{ color: '#8b5cf6' }}>
                            <IconLink size={12} />
                          </span>
                        )}
                        {meta?.type && (
                          <span
                            style={{
                              fontSize: '0.7rem',
                              color: 'var(--color-text-muted)',
                              fontWeight: 400,
                              background: 'var(--color-bg-subtle, rgba(0,0,0,0.04))',
                              padding: '1px 5px',
                              borderRadius: '4px',
                            }}
                          >
                            {meta.type}
                          </span>
                        )}
                      </div>
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {displayedRows.length === 0 ? (
                <tr>
                  <td
                    colSpan={tableColumns.length + 1}
                    style={{ padding: '3rem', textAlign: 'center', color: 'var(--color-text-muted)' }}
                  >
                    {searchQuery ? `No records matching "${searchQuery}" in ${selectedTable}` : 'No records returned for this table'}
                  </td>
                </tr>
              ) : (
                displayedRows.map((row, rowIdx) => {
                  const absoluteRowIdx = startIndex + rowIdx + 1;
                  return (
                    <tr
                      key={rowIdx}
                      style={{
                        borderBottom: '1px solid var(--color-border)',
                        background: rowIdx % 2 === 0 ? 'transparent' : 'var(--color-bg-subtle, rgba(0,0,0,0.015))',
                      }}
                    >
                      <td
                        style={{
                          padding: '8px 14px',
                          color: 'var(--color-text-muted)',
                          fontSize: '0.78rem',
                          fontFamily: 'monospace',
                        }}
                      >
                        {absoluteRowIdx}
                      </td>
                      {tableColumns.map((col) => {
                        const val = row[col];
                        const isUnresolved =
                          val === '[Unresolved]' ||
                          val === null ||
                          val === undefined ||
                          (typeof val === 'string' && val.trim() === '[Unresolved]');
                        const isInferred = typeof val === 'string' && val.includes('(inferred)');

                        return (
                          <td
                            key={col}
                            style={{
                              padding: '8px 14px',
                              color: 'var(--color-text-main)',
                              whiteSpace: 'nowrap',
                              maxWidth: '320px',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                            }}
                          >
                            {isUnresolved ? (
                              <span
                                style={{
                                  display: 'inline-block',
                                  padding: '2px 7px',
                                  borderRadius: '4px',
                                  fontSize: '0.75rem',
                                  background: 'rgba(245, 158, 11, 0.12)',
                                  color: '#b45309',
                                  fontWeight: 600,
                                  fontFamily: 'monospace',
                                }}
                              >
                                [Unresolved]
                              </span>
                            ) : isInferred ? (
                              <span
                                style={{
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: '4px',
                                  padding: '2px 7px',
                                  borderRadius: '4px',
                                  fontSize: '0.78rem',
                                  background: 'rgba(14, 165, 233, 0.12)',
                                  color: '#0284c7',
                                  fontWeight: 500,
                                }}
                              >
                                {String(val)}
                              </span>
                            ) : typeof val === 'boolean' ? (
                              <span style={{ fontFamily: 'monospace', color: val ? '#10b981' : '#6b7280' }}>
                                {String(val)}
                              </span>
                            ) : (
                              String(val ?? '')
                            )}
                          </td>
                        );
                      })}
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* ─── 7. Validation Issues & Unresolved Fields Inspector ─── */}
      <div className="card" style={{ padding: '1.25rem 1.5rem', background: 'var(--color-bg-surface)' }}>
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            cursor: 'pointer',
          }}
          onClick={() => setShowValidationIssues(!showValidationIssues)}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <span
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                width: '28px',
                height: '28px',
                borderRadius: '6px',
                background: filteredIssues.length > 0 ? 'rgba(245, 158, 11, 0.12)' : 'rgba(16, 185, 129, 0.12)',
                color: filteredIssues.length > 0 ? '#b45309' : '#10b981',
              }}
            >
              {filteredIssues.length > 0 ? <IconWarning size={16} /> : <IconCheck size={16} />}
            </span>
            <div>
              <div style={{ fontWeight: 600, color: 'var(--color-text-main)', fontSize: '0.95rem' }}>
                Workflow Validation &amp; Quality Audit ({filteredIssues.length} reported issues)
              </div>
              <div style={{ fontSize: '0.8rem', color: 'var(--color-text-muted)' }}>
                Deterministic audit of missing keys, type constraints, and unresolved values across records
              </div>
            </div>
          </div>

          <button
            type="button"
            className="btn btn--secondary btn--sm"
            style={{ fontSize: '0.8rem' }}
          >
            {showValidationIssues ? 'Hide Audit Log' : 'View Audit Log'}
          </button>
        </div>

        {showValidationIssues && (
          <div style={{ marginTop: '1.25rem', borderTop: '1px solid var(--color-border)', paddingTop: '1rem' }}>
            {/* Filter buttons */}
            <div style={{ display: 'flex', gap: '8px', marginBottom: '1rem' }}>
              {(['all', 'unresolved', 'duplicate', 'referential'] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => setIssueFilter(mode)}
                  style={{
                    padding: '4px 10px',
                    borderRadius: '6px',
                    border: '1px solid var(--color-border)',
                    background: issueFilter === mode ? 'var(--color-primary)' : 'transparent',
                    color: issueFilter === mode ? '#ffffff' : 'var(--color-text-muted)',
                    fontSize: '0.78rem',
                    textTransform: 'capitalize',
                    cursor: 'pointer',
                  }}
                >
                  {mode} Issues
                </button>
              ))}
            </div>

            {filteredIssues.length === 0 ? (
              <div style={{ padding: '1rem', color: 'var(--color-success, #10b981)', fontSize: '0.88rem' }}>
                ✓ No validation issues reported for the selected filter.
              </div>
            ) : (
              <div style={{ maxHeight: '280px', overflowY: 'auto' }}>
                <table style={{ width: '100%', fontSize: '0.82rem', borderCollapse: 'collapse' }}>
                  <thead>
                    <tr style={{ textAlign: 'left', borderBottom: '1px solid var(--color-border)', color: 'var(--color-text-muted)' }}>
                      <th style={{ padding: '6px 10px', width: '160px' }}>Target Table</th>
                      <th style={{ padding: '6px 10px' }}>Reported Audit Issue</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredIssues.slice(0, 200).map((item, idx) => (
                      <tr key={idx} style={{ borderBottom: '1px solid var(--color-border)' }}>
                        <td style={{ padding: '6px 10px', fontWeight: 600, color: 'var(--color-primary)' }}>
                          {item.entity}
                        </td>
                        <td style={{ padding: '6px 10px', color: 'var(--color-text-main)' }}>
                          {item.issue}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {filteredIssues.length > 200 && (
                  <div style={{ padding: '8px 10px', fontSize: '0.78rem', color: 'var(--color-text-muted)' }}>
                    Showing first 200 of {filteredIssues.length} issues. Full details preserved in validation report JSON.
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* ─── 8. Validation Report JSON Modal ─── */}
      {showJsonModal && (
        <div className="modal-overlay" onClick={() => setShowJsonModal(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()} style={{ maxWidth: '840px', width: '92%' }}>
            <div className="modal__header">
              <span className="modal__title">
                <IconCode size={16} style={{ display: 'inline', verticalAlign: 'middle', marginRight: 6 }} />
                Consolidated Quality Report JSON
              </span>
              <button className="modal__close" onClick={() => setShowJsonModal(false)}>
                <IconX size={18} />
              </button>
            </div>
            <div className="modal__body">
              <pre className="json-preview" style={{ maxHeight: '60vh', overflowY: 'auto' }}>
                {JSON.stringify(
                  {
                    jobId: job.jobId,
                    status: job.status,
                    submittedRecordCount: submittedCount,
                    returnedRecordCount: returnedCount,
                    payloadSizeMb: job.payloadSizeMb,
                    validationReport: job.validationReport,
                    tableCounts: Object.fromEntries(
                      Object.entries(job.tablesData).map(([t, r]) => [t, r.length])
                    ),
                  },
                  null,
                  2
                )}
              </pre>
            </div>
            <div className="modal__footer">
              <button
                type="button"
                className="btn btn--secondary btn--sm"
                onClick={() => {
                  navigator.clipboard.writeText(
                    JSON.stringify(
                      {
                        jobId: job.jobId,
                        status: job.status,
                        submittedRecordCount: submittedCount,
                        returnedRecordCount: returnedCount,
                        validationReport: job.validationReport,
                      },
                      null,
                      2
                    )
                  );
                }}
              >
                Copy Report JSON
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

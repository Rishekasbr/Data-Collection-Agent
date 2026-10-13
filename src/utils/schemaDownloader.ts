import type { ConsolidatedSchema } from '../types/schema';

export interface DownloadResult {
  success: boolean;
  filename?: string;
  error?: string;
}

/**
 * Downloads the actual consolidated schema returned by the Schema Generation Agent as a valid,
 * properly formatted JSON file while preserving the complete schema structure.
 */
export function downloadConsolidatedSchema(
  schema: ConsolidatedSchema | null,
  filename = 'consolidated_schema.json'
): DownloadResult {
  try {
    if (!schema || !schema.entities || schema.entities.length === 0) {
      return {
        success: false,
        error: 'No consolidated schema data is available to download.',
      };
    }

    // Preserve any top-level metadata from the original raw agent response if available
    const rawRoot =
      schema.raw_response &&
      typeof schema.raw_response === 'object' &&
      !Array.isArray(schema.raw_response)
        ? (schema.raw_response as Record<string, unknown>)
        : {};

    // Assemble the complete schema structure preserving all metadata, entities, columns, relationships, and mappings
    const consolidatedPayload: Record<string, unknown> = {
      ...rawRoot,
      // Canonical entities structure with full columns, data types, PKs, FKs, and source lineage
      entities: schema.entities.map((entity) => ({
        id: entity.id,
        name: entity.name,
        description: entity.description || undefined,
        primary_keys: entity.primary_keys && entity.primary_keys.length > 0 ? entity.primary_keys : undefined,
        columns: entity.columns.map((col) => ({
          name: col.name,
          data_type: col.data_type,
          is_primary_key: col.is_primary_key || false,
          is_foreign_key: col.is_foreign_key || false,
          description: col.description || undefined,
          confidence: typeof col.confidence === 'number' ? col.confidence : undefined,
          sources: col.sources || [],
          notes: col.notes || undefined,
        })),
        source_tables: entity.source_tables || [],
        tags: entity.tags || [],
      })),
      // Synchronized relationships: both confirmed and suggested with evidence
      relationships: schema.relationships.map((rel) => ({
        id: rel.id,
        source_entity: rel.source_entity,
        source_column: rel.source_column,
        source_dataset: rel.source_dataset || undefined,
        source_table: rel.source_table || undefined,
        target_entity: rel.target_entity,
        target_column: rel.target_column,
        target_dataset: rel.target_dataset || undefined,
        target_table: rel.target_table || undefined,
        type: rel.type,
        status: rel.status,
        reason: rel.reason || undefined,
        confidence: typeof rel.confidence === 'number' ? rel.confidence : undefined,
        is_mapped_to_entities: rel.is_mapped_to_entities,
      })),
      source_mappings: schema.source_mappings || [],
      uncertainties: schema.uncertainties || [],
      summary: schema.summary,
      source_datasets: schema.source_datasets || [],
      generated_at: schema.received_at || new Date().toISOString(),
      schema_format_version: '2.0',
    };

    // Also mirror to 'tables' if original raw output used 'tables' key
    if ('tables' in rawRoot && Array.isArray(rawRoot.tables)) {
      consolidatedPayload.tables = consolidatedPayload.entities;
    }

    // Generate valid, properly formatted JSON
    const jsonString = JSON.stringify(consolidatedPayload, null, 2);

    // Verify it parses cleanly without throwing
    JSON.parse(jsonString);

    // Trigger browser download
    const blob = new Blob([jsonString], { type: 'application/json;charset=utf-8' });
    const blobUrl = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = blobUrl;
    link.setAttribute('download', filename);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(blobUrl);

    return {
      success: true,
      filename,
    };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      success: false,
      error: `Failed to download schema JSON: ${message}`,
    };
  }
}

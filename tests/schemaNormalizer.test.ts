import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  describeResponseTopLevelKeys,
  extractJsonObject,
  normalizeConsolidatedSchema,
} from '../src/utils/schemaNormalizer.ts';
import { analyzeSchemaLinks } from '../src/utils/schemaExplorerHelpers.ts';
import { deduplicateSchemaConnections } from '../src/utils/erDiagramRouter.ts';
import { submitPayload } from '../src/utils/webhookClient.ts';
import { buildPayload } from '../src/utils/payloadBuilder.ts';
import type { DatasetInfo, SubmissionPayload } from '../src/types/index.ts';

function buildSampleSchema() {
  return {
    entities: [
      {
        entity_name: 'suppliers',
        primary_key: 'id',
        source_tables: ['A.suppliers', 'B.suppliers_2'],
        columns: [
          {
            column_name: 'id',
            data_type: 'integer',
            source_columns: ['A.suppliers.id', 'B.suppliers_2.id'],
          },
          {
            column_name: 'name',
            data_type: 'string',
            source_columns: ['A.suppliers.name'],
          },
        ],
      },
      {
        entity_name: 'purchase_orders',
        primary_key: 'id',
        source_tables: ['A.purchase_orders'],
        columns: [
          {
            column_name: 'id',
            data_type: 'integer',
            source_columns: ['A.purchase_orders.id'],
          },
          {
            column_name: 'supplier_id',
            data_type: 'integer',
            source_columns: ['A.purchase_orders.supplier_id'],
          },
        ],
      },
    ],
    relationships: [
      {
        from: 'purchase_orders.supplier_id',
        to: 'suppliers.id',
        status: 'inferred',
      },
      {
        from: 'purchase_orders.supplier_id',
        to: 'suppliers.id',
        status: 'inferred_by_name',
      },
    ],
  };
}

function assertSampleSchemaNormalized(raw: unknown) {
  const normalized = normalizeConsolidatedSchema(raw);
  assert.ok(normalized, 'Expected normalized schema to be non-null');
  assert.equal(normalized.entities.length, 2);

  const suppliers = normalized.entities.find((e) => e.name === 'suppliers');
  const po = normalized.entities.find((e) => e.name === 'purchase_orders');
  assert.ok(suppliers, 'Expected suppliers entity');
  assert.ok(po, 'Expected purchase_orders entity');

  const supplierPk = suppliers.columns.find((c) => c.name === 'id');
  assert.equal(supplierPk?.is_primary_key, true);
  assert.deepEqual(suppliers.primary_keys, ['id']);
  assert.equal(supplierPk?.sources.length, 2);

  const poPk = po.columns.find((c) => c.name === 'id');
  const poFk = po.columns.find((c) => c.name === 'supplier_id');
  assert.equal(poPk?.is_primary_key, true);
  assert.equal(poFk?.is_foreign_key, true);

  assert.ok(normalized.relationships.length >= 1);
  const rel = normalized.relationships[0];
  assert.equal(rel.source_entity, 'purchase_orders');
  assert.equal(rel.source_column, 'supplier_id');
  assert.equal(rel.target_entity, 'suppliers');
  assert.equal(rel.target_column, 'id');
  assert.equal(rel.status, 'inferred');
}

describe('schemaNormalizer', () => {
  it('normalizes bare schema with primary_key string, table.column split, FK marking, and inferred status', () => {
    assertSampleSchemaNormalized(buildSampleSchema());
  });

  it('extracts schema from { result: { _responseData } } and skips input datasets/source_schema', () => {
    const wrapped = {
      success: true,
      executionId: 'exec-123',
      datasets: [
        {
          dataset_name: 'InputDataset',
          tables: [{ table_name: 'wrong_input_table', columns: ['a'] }],
        },
      ],
      source_schema: {
        tables: [{ table_name: 'wrong_source_schema', columns: ['b'] }],
      },
      result: {
        _responseData: buildSampleSchema(),
        items: [{ json: buildSampleSchema() }],
      },
      status: 'completed',
    };

    const extracted = extractJsonObject(wrapped);
    assert.ok(extracted && Array.isArray(extracted.entities));
    assertSampleSchemaNormalized(wrapped);
  });

  it('extracts schema from { items: [{ json }] } including stringified JSON', () => {
    const wrappedObj = { items: [{ json: buildSampleSchema() }] };
    assertSampleSchemaNormalized(wrappedObj);

    const wrappedStr = JSON.stringify({
      items: [{ json: JSON.stringify(buildSampleSchema()) }],
    });
    assertSampleSchemaNormalized(wrappedStr);
  });

  it('extracts schema from { consolidated_schema } and nested wrapper keys (body, response, output, data)', () => {
    assertSampleSchemaNormalized({ consolidated_schema: buildSampleSchema() });
    assertSampleSchemaNormalized({
      body: { response: { output: { data: { consolidated_schema: buildSampleSchema() } } } },
    });
  });

  it('treats status "inferred_by_name" as "inferred" and splits at last dot for table.column', () => {
    const schema = {
      entities: [
        { entity_name: 'public.customers', primary_key: 'id', columns: [{ column_name: 'id' }] },
        {
          entity_name: 'public.orders',
          primary_key: 'id',
          columns: [{ column_name: 'id' }, { column_name: 'customer_id' }],
        },
      ],
      relationships: [
        {
          from: 'public.orders.customer_id',
          to: 'public.customers.id',
          status: 'inferred_by_name',
        },
      ],
    };

    const normalized = normalizeConsolidatedSchema(schema);
    assert.ok(normalized);
    const rel = normalized.relationships.find(
      (r) => r.source_entity === 'public.orders' && r.source_column === 'customer_id'
    );
    assert.ok(rel, 'Expected public.orders.customer_id relationship to resolve');
    assert.equal(rel.source_entity, 'public.orders');
    assert.equal(rel.source_column, 'customer_id');
    assert.equal(rel.target_entity, 'public.customers');
    assert.equal(rel.target_column, 'id');
    assert.equal(rel.status, 'inferred');

    const orders = normalized.entities.find((e) => e.name === 'public.orders');
    assert.equal(orders?.columns.find((c) => c.name === 'customer_id')?.is_foreign_key, true);
  });
});

describe('webhookClient submitPayload', () => {
  const minimalPayload: SubmissionPayload = {
    datasets: [],
    summary: { dataset_count: 0, total_table_count: 0 },
  };

  it('buildPayload omits user_requirement and user_requirements from submission payload', () => {
    const built = buildPayload([]);
    assert.equal('user_requirement' in built, false);
    assert.equal('user_requirements' in built, false);
    assert.deepEqual(Object.keys(built), ['datasets', 'summary']);
  });

  it('reads body once with response.text() and returns error with top-level keys if no entities found', async () => {
    const origFetch = globalThis.fetch;
    let textReadCount = 0;

    globalThis.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => {
          textReadCount += 1;
          return JSON.stringify({ success: true, status: 'completed', foo: 'bar' });
        },
        json: async () => {
          throw new Error('response.json() should not be called');
        },
      }) as unknown as Response) as typeof fetch;

    try {
      const res = await submitPayload(minimalPayload, 'https://example.test/webhook');
      assert.equal(textReadCount, 1);
      assert.equal(res.status, 'error');
      assert.match(res.errorMessage || '', /Top-level keys: success, status, foo/);
      assert.equal(describeResponseTopLevelKeys({ a: 1, b: 2 }), 'a, b');
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});


describe('domain-aware relationship detection', () => {
  it('healthcare_dataset + manufacturing_dataset_2 produces exactly the 4 schema-stated connections', () => {
    const uploadedDatasets: DatasetInfo[] = [
      {
        id: 'ds-health',
        dataset_name: 'healthcare_dataset',
        original_zip_filename: 'healthcare_dataset.zip',
        table_count: 4,
        processing_status: 'complete',
        excluded: false,
        skipped_files: [],
        nested_archives: [],
        tables: [
          {
            table_name: 'patients',
            original_filename: 'patients.csv',
            relative_path: 'patients.csv',
            column_count: 2,
            columns: ['id', 'name'],
            header_row: ['id', 'name'],
            sample_rows: [
              { id: 'P1', name: 'Alice' },
              { id: 'P2', name: 'Bob' },
            ],
            total_data_rows: 2,
            parse_status: 'complete',
            warnings: [],
            excluded: false,
          },
          {
            table_name: 'doctors',
            original_filename: 'doctors.csv',
            relative_path: 'doctors.csv',
            column_count: 3,
            columns: ['id', 'name', 'specialty'],
            header_row: ['id', 'name', 'specialty'],
            sample_rows: [{ id: 'D1', name: 'Dr. Lee', specialty: 'Cardiology' }],
            total_data_rows: 1,
            parse_status: 'complete',
            warnings: [],
            excluded: false,
          },
          {
            table_name: 'appointments',
            original_filename: 'appointments.csv',
            relative_path: 'appointments.csv',
            column_count: 4,
            columns: ['id', 'patient_id', 'doctor_id', 'status'],
            header_row: ['id', 'patient_id', 'doctor_id', 'status'],
            sample_rows: [{ id: 'A1', patient_id: 'P1', doctor_id: 'D1', status: 'Scheduled' }],
            total_data_rows: 1,
            parse_status: 'complete',
            warnings: [],
            excluded: false,
          },
          {
            table_name: 'prescriptions',
            original_filename: 'prescriptions.csv',
            relative_path: 'prescriptions.csv',
            column_count: 3,
            columns: ['id', 'appointment_id', 'medication'],
            header_row: ['id', 'appointment_id', 'medication'],
            sample_rows: [{ id: 'RX1', appointment_id: 'A1', medication: 'Amoxicillin' }],
            total_data_rows: 1,
            parse_status: 'complete',
            warnings: [],
            excluded: false,
          },
        ],
      },
      {
        id: 'ds-mfg',
        dataset_name: 'manufacturing_dataset_2',
        original_zip_filename: 'manufacturing_dataset_2.zip',
        table_count: 2,
        processing_status: 'complete',
        excluded: false,
        skipped_files: [],
        nested_archives: [],
        tables: [
          {
            table_name: 'clients',
            original_filename: 'clients.csv',
            relative_path: 'clients.csv',
            column_count: 2,
            columns: ['id', 'name'],
            header_row: ['id', 'name'],
            sample_rows: [{ id: 'C10', name: 'Acme Factory' }],
            total_data_rows: 1,
            parse_status: 'complete',
            warnings: [],
            excluded: false,
          },
          {
            table_name: 'purchase_orders',
            original_filename: 'purchase_orders.csv',
            relative_path: 'purchase_orders.csv',
            column_count: 3,
            columns: ['id', 'cus_id', 'status'],
            header_row: ['id', 'cus_id', 'status'],
            sample_rows: [{ id: 'PO1', cus_id: 'C10', status: 'Open' }],
            total_data_rows: 1,
            parse_status: 'complete',
            warnings: [],
            excluded: false,
          },
        ],
      },
    ];

    const rawSchemaWithNoise = {
      entities: [
        {
          entity_name: 'patients',
          primary_key: 'id',
          source_tables: ['healthcare_dataset.patients'],
          columns: [
            { column_name: 'id', data_type: 'string', source_columns: ['healthcare_dataset.patients.id'] },
            { column_name: 'name', data_type: 'string', source_columns: ['healthcare_dataset.patients.name'] },
          ],
        },
        {
          entity_name: 'doctors',
          primary_key: 'id',
          source_tables: ['healthcare_dataset.doctors'],
          columns: [
            { column_name: 'id', data_type: 'string', source_columns: ['healthcare_dataset.doctors.id'] },
            { column_name: 'name', data_type: 'string', source_columns: ['healthcare_dataset.doctors.name'] },
          ],
        },
        {
          entity_name: 'appointments',
          primary_key: 'id',
          source_tables: ['healthcare_dataset.appointments'],
          columns: [
            { column_name: 'id', data_type: 'string', source_columns: ['healthcare_dataset.appointments.id'] },
            { column_name: 'patient_id', data_type: 'string', source_columns: ['healthcare_dataset.appointments.patient_id'] },
            { column_name: 'doctor_id', data_type: 'string', source_columns: ['healthcare_dataset.appointments.doctor_id'] },
            { column_name: 'status', data_type: 'string', source_columns: ['healthcare_dataset.appointments.status'] },
          ],
        },
        {
          entity_name: 'prescriptions',
          primary_key: 'id',
          source_tables: ['healthcare_dataset.prescriptions'],
          columns: [
            { column_name: 'id', data_type: 'string', source_columns: ['healthcare_dataset.prescriptions.id'] },
            { column_name: 'appointment_id', data_type: 'string', source_columns: ['healthcare_dataset.prescriptions.appointment_id'] },
          ],
        },
        {
          entity_name: 'clients',
          primary_key: 'id',
          source_tables: ['manufacturing_dataset_2.clients'],
          columns: [
            { column_name: 'id', data_type: 'string', source_columns: ['manufacturing_dataset_2.clients.id'] },
            { column_name: 'name', data_type: 'string', source_columns: ['manufacturing_dataset_2.clients.name'] },
          ],
        },
        {
          entity_name: 'purchase_orders',
          primary_key: 'id',
          source_tables: ['manufacturing_dataset_2.purchase_orders'],
          columns: [
            { column_name: 'id', data_type: 'string', source_columns: ['manufacturing_dataset_2.purchase_orders.id'] },
            { column_name: 'cus_id', data_type: 'string', source_columns: ['manufacturing_dataset_2.purchase_orders.cus_id'] },
            { column_name: 'status', data_type: 'string', source_columns: ['manufacturing_dataset_2.purchase_orders.status'] },
          ],
        },
      ],
      relationships: [
        // Real connections + noisy id->id / same-name links that must be removed
        { from: 'appointments.patient_id', to: 'patients.id', status: 'inferred' },
        { from: 'patients.id', to: 'doctors.id', status: 'suggested' },
        { from: 'patients.id', to: 'clients.id', status: 'suggested' },
        { from: 'patients.name', to: 'clients.name', status: 'suggested' },
      ],
    };

    const normalized = normalizeConsolidatedSchema(rawSchemaWithNoise, undefined, uploadedDatasets);
    assert.ok(normalized);
    assert.equal(normalized.domain_mode, 'different');

    const keys = normalized.relationships
      .map((r) => `${r.source_entity}.${r.source_column}->${r.target_entity}.${r.target_column}`)
      .sort();

    assert.deepEqual(keys, [
      'appointments.doctor_id->doctors.id',
      'appointments.patient_id->patients.id',
      'prescriptions.appointment_id->appointments.id',
      'purchase_orders.cus_id->clients.id',
    ]);

    // Diagram connections, explorer counts, and summary counts all match = 4
    const diagram = deduplicateSchemaConnections(normalized.entities, normalized.relationships);
    assert.equal(diagram.connections.length, 4);
    const explorer = analyzeSchemaLinks(normalized, { showWeakLinks: true, showSameNameLinks: true });
    assert.equal(explorer.counts.total, 4);
    assert.equal(normalized.summary.total_relationships, 4);
  });

  it('keeps id->id and key-matching connections when both datasets are clearly in the SAME domain', () => {
    const rawSameDomain = {
      entities: [
        {
          entity_name: 'patients',
          primary_key: 'id',
          source_tables: ['clinic_a.patients'],
          columns: [
            { column_name: 'id', data_type: 'string', source_columns: ['clinic_a.patients.id'] },
            { column_name: 'diagnosis', data_type: 'string', source_columns: ['clinic_a.patients.diagnosis'] },
          ],
        },
        {
          entity_name: 'appointments',
          primary_key: 'id',
          source_tables: ['clinic_b.appointments'],
          columns: [
            { column_name: 'id', data_type: 'string', source_columns: ['clinic_b.appointments.id'] },
            { column_name: 'patient_id', data_type: 'string', source_columns: ['clinic_b.appointments.patient_id'] },
            { column_name: 'doctor_id', data_type: 'string', source_columns: ['clinic_b.appointments.doctor_id'] },
          ],
        },
      ],
      relationships: [],
    };

    const normalized = normalizeConsolidatedSchema(rawSameDomain);
    assert.ok(normalized);
    assert.equal(normalized.domain_mode, 'same');
    const hasIdToId = normalized.relationships.some(
      (r) => r.source_column === 'id' && r.target_column === 'id'
    );
    assert.equal(hasIdToId, true, 'Expected id -> id connection to remain in same-domain mode');
  });

  it('treats unclear dataset domains as different and excludes id->id', () => {
    const rawUnclear = {
      entities: [
        {
          entity_name: 'alpha_items',
          primary_key: 'id',
          source_tables: ['ds_one.alpha_items'],
          columns: [{ column_name: 'id', data_type: 'string', source_columns: ['ds_one.alpha_items.id'] }],
        },
        {
          entity_name: 'beta_items',
          primary_key: 'id',
          source_tables: ['ds_two.beta_items'],
          columns: [{ column_name: 'id', data_type: 'string', source_columns: ['ds_two.beta_items.id'] }],
        },
      ],
      relationships: [{ from: 'alpha_items.id', to: 'beta_items.id', status: 'suggested' }],
    };

    const normalized = normalizeConsolidatedSchema(rawUnclear);
    assert.ok(normalized);
    assert.equal(normalized.domain_mode, 'different');
    assert.equal(normalized.relationships.length, 0);
  });
});

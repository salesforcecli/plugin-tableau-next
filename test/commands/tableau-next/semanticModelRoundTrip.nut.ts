/*
 * Copyright 2025, Salesforce, Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */
import { expect } from 'chai';
import type { TableauNextExportResult } from '../../../src/commands/tableau-next/export.js';
import { type Bundle, type BundleAsset, readBundle } from '../../../src/shared/bundle.js';
import { type Created, describeWithOrgs, OrgSession, readFixture, uniqueName } from '../../shared/orgSession.js';

// Creates a base semantic model (three joined Superstore objects, calculated dimensions and measures, metrics,
// two parameters, a logical view and business preferences text) and an extension model on it with calculated
// fields of its own, in the source org. Exports the extension with its base, imports both into the target org,
// checks the base is created first, both match the source and the parameters, the logical view and the business
// preferences come across, and queries the extension in the target. Then deletes all four copies. Both orgs
// need the Superstore_Orders, Superstore_Returns and Superstore_People data model objects; without them the
// suite skips.
const DATA_MODEL_OBJECTS = ['Superstore_Orders__dlm', 'Superstore_Returns__dlm', 'Superstore_People__dlm'];
const CREATE_PATH = '/ssot/semantic/models?allowUnmapped=true&allowExternalDefinitions=true';

describeWithOrgs('tableau-next semantic model round trip NUTs', () => {
  const orgs = new OrgSession();
  const { sourceOrg, targetOrg } = orgs;
  const base = uniqueName('NUT_RoundTrip_SDM');
  const extension = uniqueName('NUT_RoundTrip_Ext');
  const model = (org: string, name: string): Created => ({
    org,
    what: `semantic model ${name}`,
    path: `/ssot/semantic/models/${name}`,
    deletePath: (id) => `/ssot/semantic/models/${id}`,
  });
  const findModel = (org: string, name: string): Promise<string | undefined> =>
    orgs.find(org, `semantic model ${name}`, `/ssot/semantic/models/${name}`);
  /** Base first: the order import creates them in. */
  const expected = [
    { type: 'SemanticModel', name: base },
    { type: 'SemanticModel', name: extension },
  ];
  /** The base model's business preferences, which the export and the import must keep. */
  const { businessPreferences } = readFixture('round-trip-semantic-model.json') as { businessPreferences: string };
  /** The parts of the parameters and the logical view the export and the import must keep. */
  const PARAMETERS = [
    { apiName: 'Top_N', type: 'Range', dataType: 'Number', defaultValue: '10' },
    { apiName: 'Region_Choice', type: 'List', dataType: 'Text', defaultValue: 'West' },
  ];
  const LOGICAL_VIEW = {
    apiName: 'Returned_Orders',
    semanticViewTypeEnum: 'HardJoin',
    objects: ['Lv_Orders', 'Lv_Returns'],
    relationships: ['Lv_Orders_Lv_Returns'],
  };
  type Named = { apiName?: string };
  type Parameter = Named & { type?: string; dataType?: string; defaultValue?: string; allowedValues?: unknown[] };
  type LogicalView = Named & {
    semanticViewTypeEnum?: string;
    semanticDataObjects?: Named[];
    semanticRelationships?: Named[];
  };
  const expectParametersAndLogicalView = (definition: Record<string, unknown>, where: string): void => {
    const parameters = (definition.semanticParameters ?? []) as Parameter[];
    expect(
      parameters.map(({ apiName, type, dataType, defaultValue }) => ({ apiName, type, dataType, defaultValue })),
      `${where} parameters`
    ).to.have.deep.members(PARAMETERS);
    expect(
      parameters.find(({ apiName }) => apiName === 'Region_Choice')?.allowedValues,
      `${where} region choices`
    ).to.have.length(4);
    const views = (definition.semanticLogicalViews ?? []) as LogicalView[];
    expect(
      views.map((view) => ({
        apiName: view.apiName,
        semanticViewTypeEnum: view.semanticViewTypeEnum,
        objects: (view.semanticDataObjects ?? []).map(({ apiName }) => apiName),
        relationships: (view.semanticRelationships ?? []).map(({ apiName }) => apiName),
      })),
      `${where} logical views`
    ).to.deep.equal([LOGICAL_VIEW]);
  };
  let exported: TableauNextExportResult;
  let sourceBundle: Bundle;

  before(async function () {
    await orgs.start();
    await orgs.requireDataModelObjects(this, DATA_MODEL_OBJECTS);
    await orgs.probeExport(this, `--semantic-model ${base}`);
    for (const name of [base, extension]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await findModel(targetOrg, name), `${name} already exists in ${targetOrg}`).to.equal(undefined);
    }
    await orgs.create(model(sourceOrg, base), CREATE_PATH, {
      ...readFixture('round-trip-semantic-model.json'),
      apiName: base,
    });
    await orgs.create(model(sourceOrg, extension), CREATE_PATH, {
      ...readFixture('round-trip-semantic-model-extension.json'),
      apiName: extension,
      baseModels: [{ apiName: base }],
    });
  });

  after(() => orgs.cleanUp());

  it('exports the extension model with its base model from the source org', async () => {
    const output = await orgs.export('export', `--semantic-model ${extension} --with-dependencies`);
    expect(output.shellOutput.code, `export failed: ${String(output.jsonOutput?.message)}`).to.equal(0);
    exported = output.jsonOutput?.result as TableauNextExportResult;
    expect(exported.requested).to.deep.equal([{ type: 'SemanticModel', name: extension }]);
    // In file order, which is the server's; import sorts it (checked below).
    expect(exported.assets).to.have.deep.members(expected);
    expect(exported.dependencies).to.deep.equal([]);

    sourceBundle = await readBundle(exported.path);
    expect(sourceBundle.assets.map(({ type, name }) => ({ type, name }))).to.have.deep.members(expected);
    const byName = (bundle: Bundle, name: string): BundleAsset =>
      bundle.assets.find((asset) => asset.name === name) as BundleAsset;
    const [baseAsset, extensionAsset] = [byName(sourceBundle, base), byName(sourceBundle, extension)];
    expect(extensionAsset.dependencies).to.deep.include({ type: 'SemanticModel', name: base });
    expect(extensionAsset.definition.baseModels).to.deep.equal([{ apiName: base }]);
    expect(baseAsset.definition.businessPreferences, `${base} business preferences`).to.equal(businessPreferences);
    expectParametersAndLogicalView(baseAsset.definition, base);
    const apiNames = (key: string, definition: Record<string, unknown>): unknown[] =>
      ((definition[key] ?? []) as Array<{ apiName?: string }>).map((item) => item.apiName);
    expect(apiNames('semanticDataObjects', baseAsset.definition)).to.have.members(['Orders', 'Returns', 'People']);
    expect(apiNames('semanticRelationships', baseAsset.definition)).to.have.members([
      'Orders_Returns',
      'Orders_People',
    ]);
    expect(apiNames('semanticMetrics', baseAsset.definition)).to.have.members(['Total_Sales', 'Total_Profit']);
    expect(apiNames('semanticCalculatedDimensions', baseAsset.definition)).to.have.members([
      'Ship_Speed',
      'Order_Returned',
    ]);
    expect(apiNames('semanticCalculatedMeasurements', baseAsset.definition)).to.have.members([
      'Profit_Ratio',
      'Avg_Discount',
    ]);
    expect(apiNames('semanticCalculatedDimensions', extensionAsset.definition)).to.include('Is_Returned');
    expect(apiNames('semanticCalculatedMeasurements', extensionAsset.definition)).to.include('Avg_Quantity');
  });

  it('previews the import into the target org without writing', async () => {
    expect(exported, 'export failed').to.not.equal(undefined);
    expect(orgs.import(exported.path, true)).to.deep.equal({
      dryRun: true,
      assets: expected.map((asset) => ({ ...asset, action: 'would-create' })),
    });
    for (const name of [base, extension]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await findModel(targetOrg, name), `dry run created ${name}`).to.equal(undefined);
    }
  });

  it('imports the base model, then the extension, into the target org', async () => {
    expect(exported, 'export failed').to.not.equal(undefined);
    orgs.expectCreated(model(targetOrg, base), model(targetOrg, extension));
    const result = orgs.import(exported.path, false);
    expect(result?.dryRun).to.equal(false);
    expect(result?.assets.map(({ type, name, action }) => ({ type, name, action }))).to.deep.equal(
      expected.map((asset) => ({ ...asset, action: 'created' }))
    );
    const usage = await orgs.destinationUsage();
    for (const asset of result?.assets ?? []) {
      expect(asset.id, `${asset.name} id`).to.be.a('string');
      expect(usage.get(String(asset.id)), `${asset.name} in the destination workspace`).to.equal('Created');
    }
    // Read straight from the target org, so this runs even when the target has no export API for the read-back.
    const copied = (await orgs.get(targetOrg, `/ssot/semantic/models/${base}`)).body as Record<string, unknown>;
    expect(copied.businessPreferences, `${base} business preferences in ${targetOrg}`).to.equal(businessPreferences);
    expectParametersAndLogicalView(copied, `${base} in ${targetOrg}`);

    const readBack = await orgs.readBack(
      exported.exportedAtVersion,
      `--semantic-model ${extension} --with-dependencies`
    );
    if (!readBack) return;
    expect(readBack.assets.map(({ type, name }) => ({ type, name }))).to.have.deep.members(expected);
    for (const asset of sourceBundle.assets) {
      // The copy is in the destination workspace; the source models are in none.
      const { workspaceId, ...copy } = readBack.assets.find(({ name }) => name === asset.name)?.definition ?? {};
      expect(workspaceId, `${asset.name} workspace`).to.be.a('string');
      expect(copy, `${asset.name} in ${targetOrg}`).to.deep.equal(asset.definition);
    }
  });

  it("queries the extension's own and inherited fields in the target org", async () => {
    expect(await findModel(targetOrg, extension), `${extension} wasn't imported`).to.be.a('string');
    const grouped = (expression: unknown): unknown => ({ expression, rowGrouping: true });
    const measure = (name: string, method: string): unknown => ({
      expression: { semanticField: { name } },
      semanticAggregationMethod: `SEMANTIC_AGGREGATION_METHOD_${method}`,
    });
    const { status, body, output } = orgs.request(targetOrg, 'POST', '/semantic-engine/gateway', {
      semanticModelApiName: extension,
      dataspace: 'default',
      structuredSemanticQuery: {
        fields: [
          grouped({ tableField: { name: 'Person', tableName: 'People' } }),
          grouped({ semanticField: { name: 'Ship_Speed' } }),
          grouped({ semanticField: { name: 'Is_Returned' } }),
          grouped({ semanticField: { name: 'Order_Returned' } }),
          {
            expression: { tableField: { name: 'Sales', tableName: 'Orders' } },
            semanticAggregationMethod: 'SEMANTIC_AGGREGATION_METHOD_SUM',
          },
          measure('Profit_Ratio', 'USER_AGG'),
          measure('Avg_Discount', 'USER_AGG'),
          measure('Avg_Quantity', 'USER_AGG'),
        ],
        options: { limitOptions: { limit: 100 } },
      },
    });
    expect(status, `semantic query failed:\n${output}`).to.be.oneOf([200, 201]);
    const rows = (body as { queryResults?: { queryData?: { rows?: unknown[] } } }).queryResults?.queryData?.rows;
    expect(rows, `${extension} returned no rows`).to.be.an('array').that.is.not.empty;
  });
});

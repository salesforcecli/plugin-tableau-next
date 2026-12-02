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
import { join } from 'node:path';
import { expect } from 'chai';
import type { TableauNextExportResult } from '../../../src/commands/tableau-next/export.js';
import { readBundle } from '../../../src/shared/bundle.js';
import {
  describeWithOrgs,
  OrgSession,
  readFixture,
  semanticModelIn,
  uniqueName,
  visualizationIn,
} from '../../shared/orgSession.js';

// Exports a visualization on its own, without its semantic model, and imports it into a target org that
// already has a model with the same API name. Checks the file holds only the visualization, and the new
// visualization reads the target's model. Both orgs need the Superstore_Orders, Superstore_Returns and
// Superstore_People data model objects; without them the suite skips.
const DATA_MODEL_OBJECTS = ['Superstore_Orders__dlm', 'Superstore_Returns__dlm', 'Superstore_People__dlm'];
const SEMANTIC_MODEL_PATH = '/ssot/semantic/models?allowUnmapped=true&allowExternalDefinitions=true';

describeWithOrgs('tableau-next visualization only round trip NUTs', () => {
  const orgs = new OrgSession();
  const { sourceOrg, sourceWorkspace, targetOrg } = orgs;
  const model = uniqueName('NUT_VizOnly_SDM');
  const visualization = uniqueName('NUT_VizOnly_Viz');
  let targetModelId: string | undefined;
  let exported: TableauNextExportResult;

  before(async function () {
    await orgs.start();
    await orgs.requireDataModelObjects(this, DATA_MODEL_OBJECTS);
    await orgs.probeExport(this, `--visualization ${visualization}`);
    for (const asset of [semanticModelIn(targetOrg, model), visualizationIn(targetOrg, visualization)]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await orgs.find(targetOrg, asset.what, asset.path), `${asset.what} already exists`).to.equal(undefined);
    }

    // The model goes into both orgs; only the visualization is copied.
    const definition = { ...readFixture('round-trip-semantic-model.json'), apiName: model };
    await orgs.create(semanticModelIn(sourceOrg, model), SEMANTIC_MODEL_PATH, definition);
    await orgs.create(semanticModelIn(targetOrg, model), SEMANTIC_MODEL_PATH, definition);
    targetModelId = await orgs.find(targetOrg, `semantic model ${model}`, `/ssot/semantic/models/${model}`);
    const fixture = readFixture('round-trip-visualization.json');
    await orgs.create(visualizationIn(sourceOrg, visualization), '/tableau/visualizations', {
      ...fixture,
      name: visualization,
      label: visualization,
      dataSource: { name: model, type: 'SemanticModel' },
      workspace: { name: sourceWorkspace },
      view: { ...(fixture.view as object), name: `${visualization}_default` },
    });
  });

  after(() => orgs.cleanUp());

  it('exports only the visualization and names its semantic model as a dependency', async () => {
    const output = await orgs.export('export', `--visualization ${visualization}`, join(orgs.dir, 'export'));
    expect(output.shellOutput.code, `export failed: ${String(output.jsonOutput?.message)}`).to.equal(0);
    exported = output.jsonOutput?.result as TableauNextExportResult;
    expect(exported.requested).to.deep.equal([{ type: 'Visualization', name: visualization }]);
    expect(exported.assets).to.deep.equal([{ type: 'Visualization', name: visualization }]);
    expect(exported.dependencies).to.deep.equal([{ type: 'SemanticModel', name: model }]);

    const bundle = await readBundle(exported.path);
    expect(bundle.assets.map(({ type, name }) => ({ type, name }))).to.deep.equal([
      { type: 'Visualization', name: visualization },
    ]);
    expect(bundle.assets[0].dependencies).to.deep.equal([{ type: 'SemanticModel', name: model }]);
  });

  it('previews the import into the target org without writing', async () => {
    expect(exported, 'export failed').to.not.equal(undefined);
    expect(orgs.import(exported.path, true)).to.deep.equal({
      dryRun: true,
      assets: [{ type: 'Visualization', name: visualization, action: 'would-create' }],
    });
    expect(
      await orgs.find(targetOrg, `visualization ${visualization}`, `/tableau/visualizations/${visualization}`)
    ).to.equal(undefined);
  });

  it("imports the visualization onto the target org's semantic model", async () => {
    expect(exported, 'export failed').to.not.equal(undefined);
    orgs.expectCreated(visualizationIn(targetOrg, visualization));
    const result = orgs.import(exported.path, false);
    expect(result?.dryRun).to.equal(false);
    expect(result?.assets.map(({ type, name, action }) => ({ type, name, action }))).to.deep.equal([
      { type: 'Visualization', name: visualization, action: 'created' },
    ]);
    const id = String(result?.assets[0].id);

    const viz = (await orgs.get(targetOrg, `/tableau/visualizations/${visualization}`)).body as {
      id?: string;
      dataSource?: { id?: string; name?: string };
    };
    expect(viz.id).to.equal(id);
    expect(viz.dataSource).to.include({ name: model, id: targetModelId });

    // The visualization is created in the destination workspace, and the model it reads is only referenced.
    const usage = await orgs.destinationUsage();
    expect(usage.get(id), 'visualization in the destination workspace').to.equal('Created');
    expect(usage.get(String(targetModelId)), 'semantic model in the destination workspace').to.equal('Referenced');
  });
});

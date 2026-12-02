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
  dashboardIn,
  describeWithOrgs,
  OrgSession,
  readFixture,
  semanticModelIn,
  uniqueName,
  visualizationIn,
} from '../../shared/orgSession.js';

// Copies a workspace: a new source workspace with a visualization and a dashboard that shows it, on a
// semantic model the workspace only references. A workspace export holds what the workspace created, so the
// model isn't copied: the import fails until the target org has it, then creates the visualization and the
// dashboard in the destination workspace, on the target's model. Both orgs need the Superstore_Orders,
// Superstore_Returns and Superstore_People data model objects; without them the suite skips.
const DATA_MODEL_OBJECTS = ['Superstore_Orders__dlm', 'Superstore_Returns__dlm', 'Superstore_People__dlm'];
const SEMANTIC_MODEL_PATH = '/ssot/semantic/models?allowUnmapped=true&allowExternalDefinitions=true';

type Reference = { id?: string; name?: string };
type Widget = { type?: string; source?: Reference };

describeWithOrgs('tableau-next workspace round trip NUTs', () => {
  const orgs = new OrgSession();
  const { sourceOrg, targetOrg, destinationWorkspace } = orgs;
  const workspace = uniqueName('NUT_WS_Source');
  const model = uniqueName('NUT_WS_SDM');
  const visualization = uniqueName('NUT_WS_Viz');
  const dashboard = uniqueName('NUT_WS_Dash');
  /** What the workspace created, in import order. */
  const expected = [
    { type: 'Visualization', name: visualization },
    { type: 'Dashboard', name: dashboard },
  ];
  const modelDefinition = { ...readFixture('round-trip-semantic-model.json'), apiName: model };
  let exported: TableauNextExportResult;

  /** The destination workspace's label and description, which import doesn't change. */
  const destinationLabel = async (): Promise<unknown> => {
    const { label, description } = (await orgs.get(targetOrg, `/tableau/workspaces/${destinationWorkspace}`))
      .body as Record<string, unknown>;
    return { label, description };
  };
  /** The target org's ids of the model and the visualization, undefined while missing. */
  const findInTarget = (): Promise<Array<string | undefined>> =>
    Promise.all(
      [semanticModelIn(targetOrg, model), visualizationIn(targetOrg, visualization)].map(({ what, path }) =>
        orgs.find(targetOrg, what, path)
      )
    );

  before(async function () {
    await orgs.start();
    await orgs.requireDataModelObjects(this, DATA_MODEL_OBJECTS);
    await orgs.probeExport(this, `--dashboard ${dashboard}`);
    const dash = dashboardIn(targetOrg, dashboard);
    expect(await findInTarget(), 'already in the target org').to.deep.equal([undefined, undefined]);
    expect(await orgs.find(targetOrg, dash.what, dash.path), `${dashboard} already exists`).to.equal(undefined);

    await orgs.createWorkspace(sourceOrg, workspace);
    // Created outside the workspace; the visualization adds it to the workspace as referenced.
    await orgs.create(semanticModelIn(sourceOrg, model), SEMANTIC_MODEL_PATH, modelDefinition);
    const fixture = readFixture('round-trip-visualization.json');
    await orgs.create(visualizationIn(sourceOrg, visualization), '/tableau/visualizations', {
      ...fixture,
      name: visualization,
      label: visualization,
      dataSource: { name: model, type: 'SemanticModel' },
      workspace: { name: workspace },
      view: { ...(fixture.view as object), name: `${visualization}_default` },
    });
    const definition = readFixture('round-trip-viz-dashboard.json') as { widgets: Record<string, Widget> };
    await orgs.create(dashboardIn(sourceOrg, dashboard), '/tableau/dashboards', {
      ...definition,
      name: dashboard,
      label: dashboard,
      workspaceIdOrApiName: workspace,
      widgets: Object.fromEntries(
        Object.entries(definition.widgets).map(([key, widget]) => [key, { ...widget, source: { name: visualization } }])
      ),
    });
  });

  after(() => orgs.cleanUp());

  it('exports what the workspace created, and names the model it references as a dependency', async () => {
    const output = await orgs.export('export', `--workspace ${workspace}`, join(orgs.dir, 'export'));
    expect(output.shellOutput.code, `export failed: ${String(output.jsonOutput?.message)}`).to.equal(0);
    exported = output.jsonOutput?.result as TableauNextExportResult;
    expect(exported.requested).to.deep.equal([{ type: 'Workspace', name: workspace }]);
    expect(exported.assets).to.have.deep.members(expected);
    expect(exported.dependencies).to.deep.equal([{ type: 'SemanticModel', name: model }]);

    const bundle = await readBundle(exported.path);
    expect(bundle.workspace).to.deep.equal({ name: workspace, label: workspace });
    expect(bundle.assets.map(({ type, name }) => ({ type, name }))).to.have.deep.members(expected);
  });

  it("fails without writing while the target org doesn't have the semantic model", async () => {
    expect(exported, 'export failed').to.not.equal(undefined);
    const failure = orgs.importFails(exported.path);
    expect(failure.name, failure.message).to.equal('MissingDependenciesError');
    expect(failure.message).to.include(`SemanticModel ${model}`);
    expect(await findInTarget()).to.deep.equal([undefined, undefined]);
  });

  it('previews the import once the target org has the semantic model', async () => {
    expect(exported, 'export failed').to.not.equal(undefined);
    await orgs.create(semanticModelIn(targetOrg, model), SEMANTIC_MODEL_PATH, modelDefinition);
    expect(orgs.import(exported.path, true)).to.deep.equal({
      dryRun: true,
      assets: expected.map((asset) => ({ ...asset, action: 'would-create' })),
    });
    expect((await findInTarget())[1], 'dry run created the visualization').to.equal(undefined);
  });

  it("copies the workspace's assets into the destination workspace, on the target's model", async () => {
    expect(exported, 'export failed').to.not.equal(undefined);
    const [modelId] = await findInTarget();
    expect(modelId, `semantic model ${model} in ${targetOrg}`).to.be.a('string');
    const before = await destinationLabel();
    orgs.expectCreated(visualizationIn(targetOrg, visualization), dashboardIn(targetOrg, dashboard));
    const result = orgs.import(exported.path, false);
    expect(result?.dryRun).to.equal(false);
    expect(result?.assets.map(({ type, name, action }) => ({ type, name, action }))).to.deep.equal(
      expected.map((asset) => ({ ...asset, action: 'created' }))
    );
    const ids = new Map((result?.assets ?? []).map((asset) => [asset.name, String(asset.id)]));

    const viz = (await orgs.get(targetOrg, `/tableau/visualizations/${visualization}`)).body as {
      dataSource?: Reference;
      workspace?: Reference;
    };
    expect(viz.dataSource).to.include({ name: model, id: modelId });
    expect(viz.workspace?.name).to.equal(destinationWorkspace);
    const dash = (await orgs.get(targetOrg, `/tableau/dashboards/${dashboard}`)).body as {
      widgets?: Record<string, Widget>;
    };
    const sources = Object.values(dash.widgets ?? {})
      .filter((widget) => String(widget.type).toLowerCase() === 'visualization')
      .map((widget) => widget.source);
    expect(sources).to.have.length(1);
    expect(sources[0]).to.include({ name: visualization, id: ids.get(visualization) });

    const usage = await orgs.destinationUsage();
    for (const [name, id] of ids) {
      expect(usage.get(id), `${name} in the destination workspace`).to.equal('Created');
    }
    expect(usage.get(String(modelId)), `${model} in the destination workspace`).to.equal('Referenced');
    // Import puts the assets into the destination workspace; it doesn't copy the source workspace's label.
    expect(await destinationLabel()).to.deep.equal(before);
  });
});

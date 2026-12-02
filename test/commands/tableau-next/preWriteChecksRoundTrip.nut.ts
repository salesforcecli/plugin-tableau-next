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
import {
  dashboardIn,
  describeWithOrgs,
  editExport,
  OrgSession,
  readFixture,
  semanticModelIn,
  uniqueName,
  visualizationIn,
  workspaceIn,
} from '../../shared/orgSession.js';

// Import checks the target org before it writes anything. Each test breaks one thing, imports, and checks
// the import fails with the error that names it and the target org has nothing new. The checks run in
// parallel, so a file that broke two would fail with either error.
const DATA_MODEL_OBJECTS = ['Superstore_Orders__dlm', 'Superstore_Returns__dlm', 'Superstore_People__dlm'];
const SEMANTIC_MODEL_PATH = '/ssot/semantic/models?allowUnmapped=true&allowExternalDefinitions=true';

/** Exports from the source org and returns the file, failing the test if the export fails. */
const exportFile = async (orgs: OrgSession, flags: string, dir: string): Promise<string> => {
  const output = await orgs.export(`export ${flags}`, flags, join(orgs.dir, dir));
  expect(output.shellOutput.code, `export failed: ${String(output.jsonOutput?.message)}`).to.equal(0);
  return (output.jsonOutput?.result as TableauNextExportResult).path;
};

// A dashboard with a text widget: needs no data model objects.
describeWithOrgs('tableau-next import workspace check NUTs', () => {
  const orgs = new OrgSession();
  const { sourceOrg, sourceWorkspace, targetOrg } = orgs;
  const dashboard = uniqueName('NUT_Checks_Dash');
  const otherWorkspace = uniqueName('NUT_Checks_WS');
  const target = dashboardIn(targetOrg, dashboard);
  let file: string;

  before(async function () {
    await orgs.start();
    await orgs.probeExport(this, `--dashboard ${dashboard}`);
    expect(await orgs.find(targetOrg, target.what, target.path), `${dashboard} already exists`).to.equal(undefined);
    await orgs.create(dashboardIn(sourceOrg, dashboard), '/tableau/dashboards', {
      ...readFixture('round-trip-dashboard.json'),
      name: dashboard,
      label: dashboard,
      workspaceIdOrApiName: sourceWorkspace,
    });
    file = await exportFile(orgs, `--dashboard ${dashboard}`, 'export');
  });

  after(() => orgs.cleanUp());

  it("fails when the destination workspace doesn't exist, and doesn't create it", async () => {
    const missing = uniqueName('NUT_Missing_WS');
    const failure = orgs.importFails(file, { destinationWorkspace: missing });
    expect(failure.name, failure.message).to.equal('WorkspaceNotFoundError');
    expect(failure.message).to.include(missing);
    const workspace = workspaceIn(targetOrg, missing);
    expect(await orgs.find(targetOrg, workspace.what, workspace.path)).to.equal(undefined);
    expect(await orgs.find(targetOrg, target.what, target.path)).to.equal(undefined);
  });

  it('fails when the asset is in another workspace of the target org, even with --overwrite', async () => {
    await orgs.createWorkspace(targetOrg, otherWorkspace);
    orgs.expectCreated(target);
    const result = orgs.import(file, false, { destinationWorkspace: otherWorkspace });
    expect(result?.assets.map(({ action }) => action)).to.deep.equal(['created']);
    const id = String(result?.assets[0].id);

    for (const overwrite of [false, true]) {
      const failure = orgs.importFails(file, { overwrite });
      expect(failure.name, `--overwrite ${overwrite}: ${String(failure.message)}`).to.equal(
        'AssetInOtherWorkspaceError'
      );
      expect(failure.message).to.include(`Dashboard ${dashboard}`);
    }
    // Still only in the other workspace, unchanged.
    expect((await orgs.destinationUsage()).has(id)).to.equal(false);
    expect((await orgs.destinationUsage(otherWorkspace)).get(id)).to.equal('Created');
  });
});

// A semantic model and a visualization on it: needs the Superstore data model objects in both orgs.
describeWithOrgs('tableau-next import data check NUTs', () => {
  const orgs = new OrgSession();
  const { sourceOrg, sourceWorkspace, targetOrg } = orgs;
  const model = uniqueName('NUT_Checks_SDM');
  const visualization = uniqueName('NUT_Checks_Viz');
  const targetModel = semanticModelIn(targetOrg, model);
  const targetVisualization = visualizationIn(targetOrg, visualization);
  let modelFile: string;
  let visualizationFile: string;

  /** Nothing from the file is in the target org. */
  const expectNothingWritten = async (): Promise<void> => {
    for (const asset of [targetModel, targetVisualization]) {
      // eslint-disable-next-line no-await-in-loop
      expect(await orgs.find(targetOrg, asset.what, asset.path), `${asset.what} in ${targetOrg}`).to.equal(undefined);
    }
  };
  /** The model file with its semantic model payload changed by `edit`. */
  const editModel = (
    name: string,
    edit: (payload: Record<string, unknown>) => Record<string, unknown>
  ): Promise<string> =>
    editExport(modelFile, join(orgs.dir, name, 'export.zip'), (path, json) =>
      path === `semanticModels/${model}/payload.json` ? edit(json) : undefined
    );

  before(async function () {
    await orgs.start();
    await orgs.requireDataModelObjects(this, DATA_MODEL_OBJECTS);
    await orgs.probeExport(this, `--semantic-model ${model}`);
    await expectNothingWritten();
    await orgs.create(semanticModelIn(sourceOrg, model), SEMANTIC_MODEL_PATH, {
      ...readFixture('round-trip-semantic-model.json'),
      apiName: model,
    });
    const fixture = readFixture('round-trip-visualization.json');
    await orgs.create(visualizationIn(sourceOrg, visualization), '/tableau/visualizations', {
      ...fixture,
      name: visualization,
      label: visualization,
      dataSource: { name: model, type: 'SemanticModel' },
      workspace: { name: sourceWorkspace },
      view: { ...(fixture.view as object), name: `${visualization}_default` },
    });
    modelFile = await exportFile(orgs, `--semantic-model ${model}`, 'model');
    visualizationFile = await exportFile(orgs, `--visualization ${visualization}`, 'visualization');
    // If a check let an import through, cleanup still removes what it wrote.
    orgs.expectCreated(targetModel, targetVisualization);
  });

  after(() => orgs.cleanUp());

  it("fails when a dependency the file doesn't hold is missing from the target org", async () => {
    const failure = orgs.importFails(visualizationFile);
    expect(failure.name, failure.message).to.equal('MissingDependenciesError');
    expect(failure.message).to.include(`SemanticModel ${model}`);
    await expectNothingWritten();
  });

  it("fails when a data model object the semantic model reads doesn't exist in the target org", async () => {
    const missing = 'NUT_Missing__dlm';
    const file = await editModel('missing-object', (payload) => ({
      ...payload,
      semanticDataObjects: (payload.semanticDataObjects as Array<Record<string, unknown>>).map((object, i) =>
        i === 0 ? { ...object, dataObjectName: missing } : object
      ),
    }));
    const failure = orgs.importFails(file);
    expect(failure.name, failure.message).to.equal('MissingDataObjectsError');
    expect(failure.message).to.include(missing);
    await expectNothingWritten();
  });

  it("fails when the semantic model's dataspace doesn't exist in the target org", async () => {
    const missing = 'NUT_Missing_Dataspace';
    const file = await editModel('missing-dataspace', (payload) => ({ ...payload, dataspace: missing }));
    const failure = orgs.importFails(file, { dryRun: true });
    expect(failure.name, failure.message).to.equal('DataspaceMismatchError');
    expect(failure.message).to.include(missing);
    await expectNothingWritten();
  });
});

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
  uniqueName,
} from '../../shared/orgSession.js';

// Imports a dashboard with a text widget, then imports it again. Import never prompts: without --overwrite
// it fails before writing anything, also with --dry-run, and with --overwrite it updates the copy in place.
// The second file has a new label, so the update shows in the target org.

describeWithOrgs('tableau-next overwrite round trip NUTs', () => {
  const orgs = new OrgSession();
  const { sourceOrg, sourceWorkspace, targetOrg } = orgs;
  const dashboard = uniqueName('NUT_Overwrite');
  const newLabel = `${dashboard} updated`;
  let exported: TableauNextExportResult;
  let edited: string;
  let id: string;

  /** The label of the target org's copy. */
  const targetLabel = async (): Promise<unknown> =>
    ((await orgs.get(targetOrg, `/tableau/dashboards/${dashboard}`)).body as { label?: unknown }).label;

  before(async function () {
    await orgs.start();
    await orgs.probeExport(this, `--dashboard ${dashboard}`);
    const target = dashboardIn(targetOrg, dashboard);
    expect(await orgs.find(targetOrg, target.what, target.path), `${dashboard} already exists`).to.equal(undefined);
    await orgs.create(dashboardIn(sourceOrg, dashboard), '/tableau/dashboards', {
      ...readFixture('round-trip-dashboard.json'),
      name: dashboard,
      label: dashboard,
      workspaceIdOrApiName: sourceWorkspace,
    });
  });

  after(() => orgs.cleanUp());

  it('exports the dashboard and imports it into the target org', async () => {
    const output = await orgs.export('export', `--dashboard ${dashboard}`, join(orgs.dir, 'export'));
    expect(output.shellOutput.code, `export failed: ${String(output.jsonOutput?.message)}`).to.equal(0);
    exported = output.jsonOutput?.result as TableauNextExportResult;
    // The same file with a new label, to show an overwrite took effect.
    edited = await editExport(exported.path, join(orgs.dir, 'edited', 'export.zip'), (path, json) =>
      path.startsWith('dashboards/') ? { ...json, label: newLabel } : undefined
    );

    orgs.expectCreated(dashboardIn(targetOrg, dashboard));
    const result = orgs.import(exported.path, false);
    expect(result?.assets.map(({ type, name, action }) => ({ type, name, action }))).to.deep.equal([
      { type: 'Dashboard', name: dashboard, action: 'created' },
    ]);
    id = String(result?.assets[0].id);
    expect(await targetLabel()).to.equal(dashboard);
  });

  it('fails without --overwrite and leaves the copy as it was', async () => {
    expect(id, 'first import failed').to.be.a('string');
    const failure = orgs.importFails(edited);
    expect(failure.name, failure.message).to.equal('AssetsExistError');
    expect(failure.message).to.include(`Dashboard ${dashboard}`);
    expect(await targetLabel()).to.equal(dashboard);
  });

  it('fails a dry run without --overwrite too', async () => {
    expect(id, 'first import failed').to.be.a('string');
    const failure = orgs.importFails(edited, { dryRun: true });
    expect(failure.name, failure.message).to.equal('AssetsExistError');
    expect(await targetLabel()).to.equal(dashboard);
  });

  it('previews the overwrite without writing', async () => {
    expect(id, 'first import failed').to.be.a('string');
    expect(orgs.import(edited, true, { overwrite: true })).to.deep.equal({
      dryRun: true,
      assets: [{ type: 'Dashboard', name: dashboard, action: 'would-update' }],
    });
    expect(await targetLabel()).to.equal(dashboard);
  });

  it('updates the copy in place with --overwrite', async () => {
    expect(id, 'first import failed').to.be.a('string');
    const result = orgs.import(edited, false, { overwrite: true });
    expect(result?.dryRun).to.equal(false);
    expect(result?.assets).to.deep.equal([{ type: 'Dashboard', name: dashboard, action: 'updated', id }]);
    expect(await targetLabel()).to.equal(newLabel);
    expect((await orgs.destinationUsage()).get(id)).to.equal('Created');
  });
});

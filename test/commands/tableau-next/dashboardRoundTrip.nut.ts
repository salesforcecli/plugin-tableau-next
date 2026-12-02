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
import { existsSync } from 'node:fs';
import { expect } from 'chai';
import type { TableauNextExportResult } from '../../../src/commands/tableau-next/export.js';
import { type Bundle, readBundle } from '../../../src/shared/bundle.js';
import { describeWithOrgs, OrgSession, readFixture, uniqueName } from '../../shared/orgSession.js';

// Creates a dashboard with a text widget in a source org, exports it, imports it into a target org, then
// deletes both copies. Each run uses its own dashboard name, so runs don't collide and a leftover from an
// interrupted run doesn't block the next one.

type Widget = { type?: string; parameters?: { content?: unknown } };

const textWidgets = (bundle: Bundle): Record<string, Widget> =>
  Object.fromEntries(
    Object.entries((bundle.assets[0].definition.widgets ?? {}) as Record<string, Widget>).filter(
      ([, widget]) => String(widget.type).toLowerCase() === 'text'
    )
  );

describeWithOrgs('tableau-next dashboard round trip NUTs', () => {
  const orgs = new OrgSession();
  const { sourceOrg, sourceWorkspace, targetOrg } = orgs;
  const dashboard = uniqueName('NUT_RoundTrip');
  const dashboardIn = (org: string): Parameters<OrgSession['create']>[0] => ({
    org,
    what: `dashboard ${dashboard}`,
    path: `/tableau/dashboards/${dashboard}`,
    deletePath: (id) => `/tableau/dashboards/${id}`,
  });
  const findDashboard = (org: string): Promise<string | undefined> =>
    orgs.find(org, `dashboard ${dashboard}`, `/tableau/dashboards/${dashboard}`);
  let exported: TableauNextExportResult;
  let sourceBundle: Bundle;

  before(async function () {
    await orgs.start();
    await orgs.probeExport(this, `--dashboard ${dashboard}`);
    expect(await findDashboard(targetOrg), `${dashboard} already exists in ${targetOrg}`).to.equal(undefined);
    // The fixture is the dashboard each run creates in the source org: one text widget.
    await orgs.create(dashboardIn(sourceOrg), '/tableau/dashboards', {
      ...readFixture('round-trip-dashboard.json'),
      name: dashboard,
      label: dashboard,
      workspaceIdOrApiName: sourceWorkspace,
    });
  });

  after(() => orgs.cleanUp());

  it('exports the dashboard and its text widget from the source org', async () => {
    const output = await orgs.export('export', `--dashboard ${dashboard}`);
    expect(output.shellOutput.code, `export failed: ${String(output.jsonOutput?.message)}`).to.equal(0);
    exported = output.jsonOutput?.result as TableauNextExportResult;
    expect(exported.requested).to.deep.equal([{ type: 'Dashboard', name: dashboard }]);
    expect(exported.assets).to.deep.equal([{ type: 'Dashboard', name: dashboard }]);
    expect(exported.dependencies).to.deep.equal([]);
    expect(exported.path.startsWith(orgs.dir)).to.equal(true);
    expect(exported.path).to.match(/export_\d{8}T\d{6}Z\.zip$/);
    expect(existsSync(exported.path)).to.equal(true);

    // The file is the server's zip; readBundle reads it the way import does.
    sourceBundle = await readBundle(exported.path);
    expect(sourceBundle.exportedAtVersion).to.equal(exported.exportedAtVersion);
    const texts = Object.values(textWidgets(sourceBundle));
    expect(texts, `Dashboard ${dashboard} has no text widget`).to.have.length.greaterThan(0);
    texts.forEach((widget) => expect(widget.parameters?.content).to.be.an('array').that.is.not.empty);
  });

  it('previews the import into the target org without writing', async () => {
    expect(exported, 'export failed').to.not.equal(undefined);
    expect(orgs.import(exported.path, true)).to.deep.equal({
      dryRun: true,
      assets: [{ type: 'Dashboard', name: dashboard, action: 'would-create' }],
    });
    expect(await findDashboard(targetOrg), 'dry run created the dashboard').to.equal(undefined);
  });

  it('imports the dashboard with its text widget into the target org', async () => {
    expect(exported, 'export failed').to.not.equal(undefined);
    orgs.expectCreated(dashboardIn(targetOrg));
    const result = orgs.import(exported.path, false);
    const asset = result?.assets[0];
    expect(result?.dryRun).to.equal(false);
    expect(result?.assets).to.have.length(1);
    expect(asset).to.include({ type: 'Dashboard', name: dashboard, action: 'created' });
    expect(asset?.id).to.be.a('string');

    // Created in the destination workspace, not only referenced from it.
    expect((await orgs.destinationUsage()).get(String(asset?.id))).to.equal('Created');

    // Read it back with the plugin itself (export is read-only) and compare the text widgets.
    const readBack = await orgs.readBack(exported.exportedAtVersion, `--dashboard ${dashboard}`);
    if (!readBack) return;
    const targetTexts = textWidgets(readBack);
    const sourceTexts = textWidgets(sourceBundle);
    expect(Object.keys(targetTexts)).to.have.members(Object.keys(sourceTexts));
    for (const [name, widget] of Object.entries(sourceTexts)) {
      expect(targetTexts[name].parameters?.content, `text widget ${name}`).to.deep.equal(widget.parameters?.content);
    }
  });
});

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
  type AnalyticsVersion,
  compareAnalyticsVersions,
  formatAnalyticsVersion,
  minAnalyticsVersion,
} from '../../../src/shared/version.js';
import {
  dashboardIn,
  describeWithOrgs,
  editExport,
  log,
  OrgSession,
  readFixture,
  uniqueName,
} from '../../shared/orgSession.js';

// Export and import between orgs on different releases, such as a newer sandbox (source) to an older
// production org (target). Each org's version is read from /releaseVersion.jsp, not through the plugin, and
// the test checks that export reads at the lower of the two and that import refuses a file newer than the
// target before writing anything. Uses a dashboard with a text widget, so it needs no data model objects.
//
// With the orgs on the same version the checks still run, but only the edited-file refusal tests anything
// beyond the other round trips. The real newer-file refusal runs only when the source is newer.

/** One patch above `version`, and the first patch of the next release. */
const newerThan = (version: AnalyticsVersion): AnalyticsVersion[] => [
  { major: version.major, patch: version.patch + 1 },
  { major: version.major + 1, patch: 0 },
];

describeWithOrgs('tableau-next cross-release round trip NUTs', () => {
  const orgs = new OrgSession();
  const { sourceOrg, sourceWorkspace, targetOrg } = orgs;
  const dashboard = uniqueName('NUT_XRelease');
  const target = dashboardIn(targetOrg, dashboard);
  let sourceVersion: AnalyticsVersion;
  let targetVersion: AnalyticsVersion;
  let exported: TableauNextExportResult;

  const exportWith = async (what: string, versionFlag: string, dir: string): Promise<TableauNextExportResult> => {
    const output = await orgs.runReadOnly<TableauNextExportResult>(
      what,
      `tableau-next export --source-org ${sourceOrg} ${versionFlag} --dashboard ${dashboard} --output-dir "${join(
        orgs.dir,
        dir
      )}" --json`
    );
    expect(output.shellOutput.code, `${what} failed: ${String(output.jsonOutput?.message)}`).to.equal(0);
    return output.jsonOutput?.result as TableauNextExportResult;
  };

  /** Import rejects `file` as newer than the target org, also as a dry run, and the target has no dashboard. */
  const expectRefused = async (file: string, fileVersion: string): Promise<void> => {
    for (const dryRun of [true, false]) {
      const failure = orgs.importFails(file, { dryRun });
      expect(failure.name, `--dry-run ${String(dryRun)}: ${String(failure.message)}`).to.equal(
        'TargetVersionTooLowError'
      );
      expect(failure.message).to.include(fileVersion).and.include(formatAnalyticsVersion(targetVersion));
    }
    expect(await orgs.find(targetOrg, target.what, target.path), `${dashboard} was written`).to.equal(undefined);
  };

  before(async function () {
    await orgs.start();
    await orgs.probeExport(this, `--dashboard ${dashboard}`);
    sourceVersion = await orgs.analyticsVersion(sourceOrg);
    targetVersion = await orgs.analyticsVersion(targetOrg);
    log(
      `Source ${sourceOrg} is at ${formatAnalyticsVersion(
        sourceVersion
      )}, target ${targetOrg} at ${formatAnalyticsVersion(targetVersion)}`
    );
    expect(await orgs.find(targetOrg, target.what, target.path), `${dashboard} already exists`).to.equal(undefined);
    await orgs.create(dashboardIn(sourceOrg, dashboard), '/tableau/dashboards', {
      ...readFixture('round-trip-dashboard.json'),
      name: dashboard,
      label: dashboard,
      workspaceIdOrApiName: sourceWorkspace,
    });
    // If a refusal let an import through, cleanup still removes what it wrote.
    orgs.expectCreated(target);
  });

  after(() => orgs.cleanUp());

  it('exports at the lower of the source and target versions', async () => {
    const lower = formatAnalyticsVersion(minAnalyticsVersion(sourceVersion, targetVersion));
    exported = await exportWith('export for the target org', `--target-org ${targetOrg}`, 'for-target');
    expect(exported.exportedAtVersion).to.equal(lower);
    // The version import checks is the one in the file's manifest.
    expect((await readBundle(exported.path)).exportedAtVersion).to.equal(lower);
  });

  it('refuses a file read at the newer source version, before writing anything', async function () {
    if (compareAnalyticsVersions(sourceVersion, targetVersion) <= 0) {
      log(`Skipping: ${sourceOrg} isn't newer than ${targetOrg}, so it can't export a file the target refuses.`);
      this.skip();
    }
    const atSource = formatAnalyticsVersion(sourceVersion);
    const newer = await exportWith('export at the source version', `--target-version ${atSource}`, 'at-source');
    expect(newer.exportedAtVersion).to.equal(atSource);
    await expectRefused(newer.path, atSource);
  });

  it('refuses a file whose version is above the target version, before writing anything', async () => {
    expect(exported, 'export failed').to.not.equal(undefined);
    for (const version of newerThan(targetVersion).map(formatAnalyticsVersion)) {
      // eslint-disable-next-line no-await-in-loop
      const file = await editExport(exported.path, join(orgs.dir, `edited-${version}`, 'export.zip'), (path, json) =>
        path === 'manifest.json' || path.endsWith('/metadata.json') ? { ...json, exportVersion: version } : undefined
      );
      // eslint-disable-next-line no-await-in-loop
      await expectRefused(file, version);
    }
  });

  it('imports the lower-version file into the target org', async () => {
    expect(exported, 'export failed').to.not.equal(undefined);
    const result = orgs.import(exported.path, false);
    expect(result?.assets).to.have.length(1);
    expect(result?.assets[0]).to.include({ type: 'Dashboard', name: dashboard, action: 'created' });
    expect((await orgs.destinationUsage()).get(String(result?.assets[0].id))).to.equal('Created');
  });
});

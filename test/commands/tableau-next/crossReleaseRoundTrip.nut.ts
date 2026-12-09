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
  type CoreRelease,
  dashboardIn,
  describeWithOrgs,
  editExport,
  log,
  OrgSession,
  readFixture,
  uniqueName,
} from '../../shared/orgSession.js';

// Export and import between orgs on different releases, such as a newer sandbox (source) to an older
// production org (target). The test checks that export reads at the lower of the two versions and that import
// refuses a file newer than the target before writing anything. Uses a dashboard with a text widget, so it
// needs no data model objects.
//
// The expected versions come from each org's /releaseVersion.jsp, fetched and parsed by the test, and converted
// and compared below without src/shared/version.ts. So a bug there (a wrong release mapping, a patch compared
// as text) makes the plugin and this test disagree instead of both being wrong.
//
// With the orgs on the same version the checks still run, but only the edited-file refusal tests anything
// beyond the other round trips. The real newer-file refusal runs only when the source is newer.

/** An analytics version: release 68, patch 14 is "68.14". */
type Version = { major: number; patch: number };

/** Core releases step by 2 per analytics release, and 264 is 68: 264.14 -> 68.14, 266.0 -> 69.00. */
const toVersion = ({ release, patch }: CoreRelease): Version => {
  expect(release % 2, `core release ${release} is odd`).to.equal(0);
  return { major: 68 + (release - 264) / 2, patch };
};
/** The export file's form: "68.14", "69.00", the patch always two digits. */
const format = ({ major, patch }: Version): string => `${major}.${patch < 10 ? '0' : ''}${patch}`;
const isNewer = (a: Version, b: Version): boolean => a.major > b.major || (a.major === b.major && a.patch > b.patch);
const lower = (a: Version, b: Version): Version => (isNewer(a, b) ? b : a);

/** One patch above `version`, and the first patch of the next release. */
const newerThan = (version: Version): Version[] => [
  { major: version.major, patch: version.patch + 1 },
  { major: version.major + 1, patch: 0 },
];

describeWithOrgs('tableau-next cross-release round trip NUTs', () => {
  const orgs = new OrgSession();
  const { sourceOrg, sourceWorkspace, targetOrg } = orgs;
  const dashboard = uniqueName('NUT_XRelease');
  const target = dashboardIn(targetOrg, dashboard);
  let sourceVersion: Version;
  let targetVersion: Version;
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
      expect(failure.message).to.include(fileVersion).and.include(format(targetVersion));
    }
    expect(await orgs.find(targetOrg, target.what, target.path), `${dashboard} was written`).to.equal(undefined);
  };

  before(async function () {
    await orgs.start();
    await orgs.probeExport(this, `--dashboard ${dashboard}`);
    sourceVersion = toVersion(await orgs.coreRelease(sourceOrg));
    targetVersion = toVersion(await orgs.coreRelease(targetOrg));
    log(`Source ${sourceOrg} is at ${format(sourceVersion)}, target ${targetOrg} at ${format(targetVersion)}`);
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
    const expected = format(lower(sourceVersion, targetVersion));
    exported = await exportWith('export for the target org', `--target-org ${targetOrg}`, 'for-target');
    expect(exported.exportedAtVersion).to.equal(expected);
    // The version import checks is the one in the file's manifest.
    expect((await readBundle(exported.path)).exportedAtVersion).to.equal(expected);
  });

  it('refuses a file read at the newer source version, before writing anything', async function () {
    if (!isNewer(sourceVersion, targetVersion)) {
      log(`Skipping: ${sourceOrg} isn't newer than ${targetOrg}, so it can't export a file the target refuses.`);
      this.skip();
    }
    const atSource = format(sourceVersion);
    const newer = await exportWith('export at the source version', `--target-version ${atSource}`, 'at-source');
    expect(newer.exportedAtVersion).to.equal(atSource);
    await expectRefused(newer.path, atSource);
  });

  it('refuses a file whose version is above the target version, before writing anything', async () => {
    expect(exported, 'export failed').to.not.equal(undefined);
    for (const version of newerThan(targetVersion).map(format)) {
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

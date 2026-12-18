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
import { mkdtemp, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from 'chai';
import sinon from 'sinon';
import { MockTestOrgData, TestContext } from '@salesforce/core/testSetup';
import { stubSfCommandUx } from '@salesforce/sf-plugins-core';
import TableauNextExport, { TableauNextExportResult } from '../../../src/commands/tableau-next/export.js';
import { TableauClient } from '../../../src/shared/tableauClient.js';
import { buildServerZip, ZipAssetSpec } from '../../shared/zipFixture.js';

describe('tableau-next export', () => {
  const $$ = new TestContext();
  const sourceOrg = new MockTestOrgData();
  const targetOrg = new MockTestOrgData();
  let outputDir: string;
  let exportMetadata: sinon.SinonStub;
  let getVersion: sinon.SinonStub;
  let ux: ReturnType<typeof stubSfCommandUx>;
  /** The bytes the stubbed export API returned last. */
  let served: Buffer;

  /** The source org answers with a zip of these assets, at the requested version. */
  const serve = (assets: ZipAssetSpec[]): void => {
    exportMetadata.callsFake(async (request: { targetVersion: string }) => {
      served = await buildServerZip(assets, {
        exportVersion: request.targetVersion,
        exportedDate: '2026-10-08T22:15:03Z',
      });
      return served;
    });
  };

  beforeEach(async () => {
    await $$.stubAuths(sourceOrg, targetOrg);
    ux = stubSfCommandUx($$.SANDBOX);
    outputDir = await mkdtemp(join(tmpdir(), 'tn-export-'));
    getVersion = $$.SANDBOX.stub(TableauClient.prototype, 'getAnalyticsVersion').resolves({ major: 68, patch: 7 });
    exportMetadata = $$.SANDBOX.stub(TableauClient.prototype, 'exportMetadata');
    serve([
      {
        type: 'Visualization',
        apiName: 'Sales_By_Category',
        label: 'Sales by Category',
        deps: [['SemanticModel', 'Sales_SDM']],
        payload: {
          name: 'Sales_By_Category',
          label: 'Sales by Category',
          workspace: { name: 'Sales' },
          dataSource: { name: 'Sales_SDM' },
        },
      },
    ]);
  });

  afterEach(() => {
    $$.restore();
  });

  // SfCommand.run is typed as a nested promise (Promise<ReturnType<run>>); awaiting it unwraps both.
  const run = async (...extra: string[]): Promise<TableauNextExportResult> => {
    const result = await TableauNextExport.run([
      '--source-org',
      sourceOrg.username,
      '--output-dir',
      outputDir,
      ...extra,
    ]);
    return result;
  };

  it("writes the server's zip unchanged to the output dir, named after its export date", async () => {
    const result = await run('--visualization', 'Sales_By_Category', '--target-version', '68.05');

    expect(result.path).to.equal(join(outputDir, 'export_20261008T221503Z.zip'));
    expect(await readdir(outputDir)).to.deep.equal(['export_20261008T221503Z.zip']);
    expect((await readFile(result.path)).equals(served)).to.be.true;
    expect(result).to.deep.include({
      requested: [{ type: 'Visualization', name: 'Sales_By_Category' }],
      exportedAtVersion: '68.05',
      assets: [{ type: 'Visualization', name: 'Sales_By_Category' }],
      dependencies: [{ type: 'SemanticModel', name: 'Sales_SDM' }],
    });
    expect(exportMetadata.calledOnce).to.be.true;
    expect(exportMetadata.firstCall.args[0]).to.deep.equal({
      targetVersion: '68.05',
      includeDependencies: false,
      assets: [{ apiName: 'Sales_By_Category', type: 'Visualization' }],
    });
  });

  it('sends includeTags with --include-tags and leaves it out otherwise', async () => {
    await run('--visualization', 'Sales_By_Category', '--target-version', '68.05');
    expect(exportMetadata.firstCall.args[0]).to.not.have.property('includeTags');
    exportMetadata.resetHistory();
    serve([{ type: 'Visualization', apiName: 'Sales_By_Category' }]);
    await run('--visualization', 'Sales_By_Category', '--target-version', '68.05', '--include-tags');
    expect(exportMetadata.firstCall.args[0].includeTags).to.equal(true);
  });

  it('never replaces an existing file: a second export in the same second gets a numbered name', async () => {
    const first = await run('--visualization', 'Sales_By_Category', '--target-version', '68.05');
    const firstZip = served;
    serve([{ type: 'Visualization', apiName: 'Other_Viz' }]);
    const second = await run('--visualization', 'Other_Viz', '--target-version', '68.05');
    // Each call builds a new zip, stamped with the current time; keep the bytes the second one wrote.
    const secondZip = served;
    const third = await run('--visualization', 'Other_Viz', '--target-version', '68.05');

    expect(first.path).to.equal(join(outputDir, 'export_20261008T221503Z.zip'));
    expect(second.path).to.equal(join(outputDir, 'export_20261008T221503Z-1.zip'));
    expect(third.path).to.equal(join(outputDir, 'export_20261008T221503Z-2.zip'));
    expect((await readFile(first.path)).equals(firstZip)).to.be.true;
    expect((await readFile(second.path)).equals(secondZip)).to.be.true;
    expect((await readdir(outputDir)).sort()).to.deep.equal([
      'export_20261008T221503Z-1.zip',
      'export_20261008T221503Z-2.zip',
      'export_20261008T221503Z.zip',
    ]);
  });

  it('creates the output dir when it does not exist', async () => {
    const nested = join(outputDir, 'a', 'b');
    const result = await TableauNextExport.run([
      '--source-org',
      sourceOrg.username,
      '--output-dir',
      nested,
      '--visualization',
      'Sales_By_Category',
      '--target-version',
      '68.05',
    ]);

    expect(result.path).to.equal(join(nested, 'export_20261008T221503Z.zip'));
    expect((await readFile(result.path)).equals(served)).to.be.true;
  });

  it('exports the assets a workspace created with --workspace, with its dependencies', async () => {
    serve([
      {
        type: 'Workspace',
        apiName: 'Sales',
        label: 'Sales',
        deps: [['Visualization', 'Sales_By_Category', 'Created']],
      },
      { type: 'Visualization', apiName: 'Sales_By_Category' },
    ]);

    const result = await run('--workspace', 'Sales', '--target-version', '68.05');

    expect(exportMetadata.firstCall.args[0]).to.deep.include({
      includeDependencies: true,
      assets: [{ apiName: 'Sales', type: 'Workspace' }],
    });
    expect(result.requested).to.deep.equal([{ type: 'Workspace', name: 'Sales' }]);
    expect(result.assets).to.deep.equal([{ type: 'Visualization', name: 'Sales_By_Category' }]);
    expect(exportMetadata.calledOnce).to.be.true;
    expect(ux.log.args.flat()).to.include('  - Visualization Sales_By_Category');
  });

  it('reads at the target org version when --target-org is given', async () => {
    // The command asks the target first, then exportAsset asks the source.
    getVersion.onFirstCall().resolves({ major: 68, patch: 3 });
    getVersion.onSecondCall().resolves({ major: 68, patch: 7 });

    const result = await run('--visualization', 'Sales_By_Category', '--target-org', targetOrg.username);

    expect(getVersion.calledTwice).to.be.true;
    expect(exportMetadata.firstCall.args[0].targetVersion).to.equal('68.03');
    expect(result.exportedAtVersion).to.equal('68.03');
  });

  it('exports a semantic model with --semantic-model', async () => {
    serve([{ type: 'SemanticModel', apiName: 'Sales_SDM', payload: { apiName: 'Sales_SDM' } }]);

    const result = await run('--semantic-model', 'Sales_SDM', '--target-version', '68.05');

    expect(result.requested).to.deep.equal([{ type: 'SemanticModel', name: 'Sales_SDM' }]);
    expect(result.assets).to.deep.equal([{ type: 'SemanticModel', name: 'Sales_SDM' }]);
    expect(exportMetadata.firstCall.args[0].assets).to.deep.equal([{ apiName: 'Sales_SDM', type: 'SemanticModel' }]);
  });

  it('asks for dependencies with --with-dependencies and lists what was included and what the target needs', async () => {
    serve([
      { type: 'Dashboard', apiName: 'Dash', deps: [['Visualization', 'Sales_By_Category']] },
      { type: 'Visualization', apiName: 'Sales_By_Category', deps: [['SemanticModel', 'Sales_SDM', 'Referenced']] },
    ]);

    const result = await run('--dashboard', 'Dash', '--with-dependencies', '--target-version', '68.05');

    expect(exportMetadata.firstCall.args[0].includeDependencies).to.equal(true);
    expect(result.assets).to.deep.equal([
      { type: 'Visualization', name: 'Sales_By_Category' },
      { type: 'Dashboard', name: 'Dash' },
    ]);
    expect(result.dependencies).to.deep.equal([{ type: 'SemanticModel', name: 'Sales_SDM' }]);
    const logged = ux.log.args.flat();
    expect(logged).to.include('Also included in the file:');
    expect(logged).to.include('  - Visualization Sales_By_Category');
    expect(logged).to.include('The target org must already have:');
    expect(logged).to.include('  - SemanticModel Sales_SDM');
  });

  it('lists what a workspace only references among what the target org must already have', async () => {
    serve([
      {
        type: 'Workspace',
        apiName: 'Src_WS',
        deps: [
          ['Dashboard', 'Blank_Dashboard', 'Referenced'],
          ['Visualization', 'Shared_Viz', 'Referenced'],
          ['Dashboard', 'Dash', 'Created'],
        ],
      },
      { type: 'Dashboard', apiName: 'Dash', deps: [['Visualization', 'Shared_Viz']] },
    ]);

    const result = await run('--workspace', 'Src_WS', '--target-version', '68.05');

    expect(result.assets).to.deep.equal([{ type: 'Dashboard', name: 'Dash' }]);
    expect(result.dependencies).to.deep.equal([
      { type: 'Visualization', name: 'Shared_Viz' },
      { type: 'Dashboard', name: 'Blank_Dashboard' },
    ]);
    const logged = ux.log.args.flat();
    expect(logged.slice(logged.indexOf('The target org must already have:'))).to.include.members([
      '  - Visualization Shared_Viz',
      '  - Dashboard Blank_Dashboard',
    ]);
  });

  it('exports several assets of any type in one call and one file', async () => {
    serve([
      { type: 'Dashboard', apiName: 'Dash_A', deps: [['Visualization', 'Viz_C']] },
      { type: 'Dashboard', apiName: 'Dash_B', requested: true },
      { type: 'Visualization', apiName: 'Viz_C', requested: true },
      { type: 'SemanticModel', apiName: 'Model_D', requested: true },
    ]);

    const result = await run(
      '--dashboard',
      'Dash_A',
      '--dashboard',
      'Dash_B',
      '--visualization',
      'Viz_C',
      '--semantic-model',
      'Model_D',
      '--target-version',
      '68.05'
    );

    expect(exportMetadata.calledOnce).to.be.true;
    expect(exportMetadata.firstCall.args[0]).to.deep.equal({
      targetVersion: '68.05',
      includeDependencies: false,
      assets: [
        { apiName: 'Dash_A', type: 'Dashboard' },
        { apiName: 'Dash_B', type: 'Dashboard' },
        { apiName: 'Viz_C', type: 'Visualization' },
        { apiName: 'Model_D', type: 'SemanticModel' },
      ],
    });
    expect(await readdir(outputDir)).to.deep.equal(['export_20261008T221503Z.zip']);
    expect((await readFile(result.path)).equals(served)).to.be.true;
    expect(result.requested).to.deep.equal([
      { type: 'Dashboard', name: 'Dash_A' },
      { type: 'Dashboard', name: 'Dash_B' },
      { type: 'Visualization', name: 'Viz_C' },
      { type: 'SemanticModel', name: 'Model_D' },
    ]);
    expect(result.assets).to.have.length(4);
    const logged = ux.log.args.flat();
    // Everything in the file was asked for, so nothing is listed as also included.
    expect(logged).to.not.include('Also included in the file:');
    expect(ux.logSuccess.args.flat().join('\n')).to.include(
      'Exported Dashboard Dash_A, Dashboard Dash_B, Visualization Viz_C, SemanticModel Model_D at version 68.05'
    );
  });

  it('sends a repeated asset only once', async () => {
    await run(
      '--visualization',
      'Sales_By_Category',
      '--visualization',
      'sales_by_category',
      '--target-version',
      '68.05'
    );

    expect(exportMetadata.firstCall.args[0].assets).to.deep.equal([
      { apiName: 'Sales_By_Category', type: 'Visualization' },
    ]);
  });

  it('refuses --workspace with another asset flag, before any call', async () => {
    try {
      await run('--workspace', 'Sales', '--dashboard', 'Dash', '--target-version', '68.05');
      expect.fail('expected a flag error');
    } catch (e) {
      expect((e as Error).message).to.match(/--workspace|--dashboard/);
    }
    expect(exportMetadata.called).to.be.false;
  });

  it('needs at least one asset flag', async () => {
    try {
      await run('--target-version', '68.05');
      expect.fail('expected a flag error');
    } catch (e) {
      expect((e as Error).message).to.match(/dashboard|visualization|semantic-model|workspace/);
    }
    expect(exportMetadata.called).to.be.false;
  });

  it('rejects the removed --include-semantic-models', async () => {
    try {
      await run('--visualization', 'Sales_By_Category', '--include-semantic-models', '--target-version', '68.05');
      expect.fail('expected a flag error');
    } catch (e) {
      expect((e as Error).message).to.include('--include-semantic-models');
    }
    expect(exportMetadata.called).to.be.false;
  });

  it('needs exactly one of --target-org and --target-version', async () => {
    try {
      await run('--visualization', 'Sales_By_Category');
      expect.fail('expected a flag error');
    } catch (e) {
      expect((e as Error).message).to.match(/target-org|target-version/);
    }
  });
});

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
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from 'chai';
import sinon from 'sinon';
import { MockTestOrgData, TestContext } from '@salesforce/core/testSetup';
import { SfError } from '@salesforce/core';
import { stubSfCommandUx } from '@salesforce/sf-plugins-core';
import TableauNextImport, { TableauNextImportResult } from '../../../src/commands/tableau-next/import.js';
import { Bundle } from '../../../src/shared/bundle.js';
import { TableauClient } from '../../../src/shared/tableauClient.js';
import { buildServerZip } from '../../shared/zipFixture.js';

const bundle: Bundle = {
  formatVersion: 1,
  exportedAt: '2026-10-08T00:00:00.000Z',
  source: { orgId: '00Dsrc', instanceUrl: 'https://src', analyticsVersion: '68.07' },
  exportedAtVersion: '68.00',
  assets: [
    {
      type: 'Visualization',
      sourceId: '1AKsrc',
      name: 'Sales_By_Category',
      label: 'Sales by Category',
      dependencies: [],
      definition: { name: 'Sales_By_Category', workspace: { id: '1Dysrc', name: 'Src_WS' } },
    },
  ],
};

describe('tableau-next import', () => {
  const $$ = new TestContext();
  const testOrg = new MockTestOrgData();
  let file: string;
  let ux: ReturnType<typeof stubSfCommandUx>;
  let createAsset: sinon.SinonStub;

  beforeEach(async () => {
    await $$.stubAuths(testOrg);
    ux = stubSfCommandUx($$.SANDBOX);
    file = join(await mkdtemp(join(tmpdir(), 'tn-import-')), 'export.json');
    await writeFile(file, JSON.stringify(bundle));
    $$.SANDBOX.stub(TableauClient.prototype, 'getAnalyticsVersion').resolves({ major: 68, patch: 7 });
    $$.SANDBOX.stub(TableauClient.prototype, 'findWorkspace').resolves({ id: '1Dytgt', name: 'Sales' });
    $$.SANDBOX.stub(TableauClient.prototype, 'getWorkspaceAssets').resolves(new Map([['1AKold', 'Created']]));
    createAsset = $$.SANDBOX.stub(TableauClient.prototype, 'createAsset').resolves({ id: '1AKnew' });
  });

  afterEach(() => {
    $$.restore();
  });

  // SfCommand.run is typed as a nested promise (Promise<ReturnType<run>>); awaiting it unwraps both.
  const run = async (...extra: string[]): Promise<TableauNextImportResult> => {
    const result = await TableauNextImport.run([
      '--target-org',
      testOrg.username,
      '--destination-workspace',
      'Sales',
      '--file',
      file,
      ...extra,
    ]);
    return result;
  };

  it('creates a new asset and returns what it did', async () => {
    $$.SANDBOX.stub(TableauClient.prototype, 'findAsset').resolves(undefined);

    const result = await run();

    expect(result).to.deep.equal({
      dryRun: false,
      assets: [{ type: 'Visualization', name: 'Sales_By_Category', action: 'created', id: '1AKnew' }],
    });
    expect(ux.table.calledOnce).to.be.true;
  });

  it('adds what the file says the workspace references, and returns those rows too', async () => {
    await writeFile(
      file,
      JSON.stringify({
        ...bundle,
        workspace: { name: 'Src_WS', label: 'Src', referenced: [{ type: 'Dashboard', name: 'Blank_Dashboard' }] },
      })
    );
    $$.SANDBOX.stub(TableauClient.prototype, 'findAsset').callsFake(async (type, name) =>
      name === 'Blank_Dashboard' ? { id: '0FKblank' } : undefined
    );
    const add = $$.SANDBOX.stub(TableauClient.prototype, 'addReferencedAsset').resolves(true);

    const result = await run();

    expect(result.assets).to.deep.equal([
      { type: 'Visualization', name: 'Sales_By_Category', action: 'created', id: '1AKnew' },
      { type: 'Dashboard', name: 'Blank_Dashboard', action: 'referenced', id: '0FKblank' },
    ]);
    expect(add.calledOnceWithExactly('1Dytgt', 'Dashboard', '0FKblank')).to.be.true;
  });

  it('reports would-reference on --dry-run and adds nothing', async () => {
    await writeFile(
      file,
      JSON.stringify({
        ...bundle,
        workspace: { name: 'Src_WS', label: 'Src', referenced: [{ type: 'Dashboard', name: 'Blank_Dashboard' }] },
      })
    );
    $$.SANDBOX.stub(TableauClient.prototype, 'findAsset').callsFake(async (type, name) =>
      name === 'Blank_Dashboard' ? { id: '0FKblank' } : undefined
    );
    const add = $$.SANDBOX.stub(TableauClient.prototype, 'addReferencedAsset').resolves(true);

    const result = await run('--dry-run');

    expect(result.assets.map((a) => a.action)).to.deep.equal(['would-create', 'would-reference']);
    expect(add.called || createAsset.called).to.be.false;
  });

  it('rejects the old --target-workspace name', async () => {
    try {
      await TableauNextImport.run(['--target-org', testOrg.username, '--target-workspace', 'Sales', '--file', file]);
      expect.fail('expected a flag error');
    } catch (e) {
      expect((e as Error).message).to.include('--target-workspace');
    }
    expect(createAsset.called).to.be.false;
  });

  it('writes nothing on --dry-run and says so', async () => {
    $$.SANDBOX.stub(TableauClient.prototype, 'findAsset').resolves(undefined);

    const result = await run('--dry-run');

    expect(result.dryRun).to.be.true;
    expect(result.assets[0].action).to.equal('would-create');
    expect(createAsset.called).to.be.false;
    expect(ux.log.args.flat()).to.include(
      'Dry run: nothing was written. Run the same command without --dry-run to import.'
    );
  });

  describe('with an asset that already exists', () => {
    let updateAsset: sinon.SinonStub;
    let confirm: sinon.SinonStub;

    beforeEach(() => {
      $$.SANDBOX.stub(TableauClient.prototype, 'findAsset').resolves({ id: '1AKold' });
      updateAsset = $$.SANDBOX.stub(TableauClient.prototype, 'updateAsset').resolves({ id: '1AKold' });
      confirm = $$.SANDBOX.stub(TableauNextImport.prototype, 'confirm').resolves(true);
    });

    it('fails without --overwrite, listing the asset, and writes nothing', async () => {
      try {
        await run('--json');
        expect.fail('expected AssetsExistError');
      } catch (e) {
        expect((e as SfError).name).to.equal('AssetsExistError');
        expect((e as SfError).message).to.equal(
          'These already exist in workspace "Sales" in the target org, so nothing was written:\n  - Visualization Sales_By_Category'
        );
        expect((e as SfError).actions?.[0]).to.include('--overwrite');
      }
      expect(updateAsset.called || createAsset.called).to.be.false;
      expect(confirm.called).to.be.false;
    });

    it('does not ask even with a terminal', async () => {
      const originalIsTTY = process.stdin.isTTY;
      process.stdin.isTTY = true;
      try {
        await run();
        expect.fail('expected AssetsExistError');
      } catch (e) {
        expect((e as SfError).name).to.equal('AssetsExistError');
      } finally {
        process.stdin.isTTY = originalIsTTY;
      }
      expect(confirm.called).to.be.false;
      expect(updateAsset.called).to.be.false;
    });

    it('updates it with --overwrite, without asking', async () => {
      const result = await run('--overwrite');

      expect(result.assets[0]).to.include({ action: 'updated', id: '1AKold' });
      expect(updateAsset.calledOnce).to.be.true;
      expect(confirm.called).to.be.false;
    });

    it('rejects the removed --no-prompt', async () => {
      try {
        await run('--no-prompt');
        expect.fail('expected a flag error');
      } catch (e) {
        expect((e as Error).message).to.include('--no-prompt');
      }
      expect(updateAsset.called || createAsset.called).to.be.false;
    });

    it('fails a --dry-run without --overwrite the same way', async () => {
      try {
        await run('--dry-run');
        expect.fail('expected AssetsExistError');
      } catch (e) {
        expect((e as SfError).name).to.equal('AssetsExistError');
      }
      expect(updateAsset.called || createAsset.called).to.be.false;
    });

    it('reports would-update on --dry-run --overwrite with an empty id, writing nothing', async () => {
      const result = await run('--dry-run', '--overwrite');

      expect(result).to.deep.equal({
        dryRun: true,
        assets: [{ type: 'Visualization', name: 'Sales_By_Category', action: 'would-update' }],
      });
      expect(ux.table.firstCall.args[0].data[0]).to.include({ Action: 'would-update', Id: '' });
      expect(updateAsset.called || createAsset.called).to.be.false;
      expect(confirm.called).to.be.false;
    });
  });

  describe('with a semantic model that already exists', () => {
    beforeEach(async () => {
      const withModel: Bundle = {
        ...bundle,
        assets: [
          {
            type: 'SemanticModel',
            sourceId: '2SMsrc',
            name: 'Superstore_Sales',
            label: 'Superstore Sales',
            dependencies: [],
            definition: { apiName: 'Superstore_Sales' },
          },
        ],
      };
      await writeFile(file, JSON.stringify(withModel));
      $$.SANDBOX.stub(TableauClient.prototype, 'findSemanticModel').resolves({
        id: '2SMold',
        name: 'Superstore_Sales',
        workspaceId: '1Dytgt',
      });
      $$.SANDBOX.stub(TableauClient.prototype, 'updateSemanticModel').resolves({ id: '2SMold' });
    });

    it('warns that it was replaced in full, in --json warnings too', async () => {
      const result = await run('--overwrite', '--json');

      expect(result.assets).to.deep.equal([
        { type: 'SemanticModel', name: 'Superstore_Sales', action: 'updated', id: '2SMold' },
      ]);
      expect(ux.warn.args.flat()).to.include(
        "These semantic models were replaced in full; definitions in the target org that aren't in the file were removed: Superstore_Sales"
      );
    });

    it('warns that it would be replaced on --dry-run --overwrite', async () => {
      await run('--overwrite', '--dry-run');

      const warnings = ux.warn.args.flat() as string[];
      expect(warnings.some((w) => w.startsWith('These semantic models would be replaced in full'))).to.be.true;
    });
  });

  it('does not warn about semantic models when none was replaced', async () => {
    $$.SANDBOX.stub(TableauClient.prototype, 'findAsset').resolves(undefined);

    await run();

    const warnings = ux.warn.args.flat() as string[];
    expect(warnings.some((w) => w.includes('semantic models'))).to.be.false;
  });

  it('imports the zip export writes', async () => {
    $$.SANDBOX.stub(TableauClient.prototype, 'findAsset').resolves(undefined);
    file = join(await mkdtemp(join(tmpdir(), 'tn-import-')), 'export_20261008T221500Z.zip');
    await writeFile(
      file,
      await buildServerZip([
        {
          type: 'Visualization',
          apiName: 'Sales_By_Category',
          payload: { name: 'Sales_By_Category', id: '1AKsrc', workspace: { id: '1Dysrc', name: 'Src_WS' } },
        },
      ])
    );

    const result = await run();

    expect(result.assets).to.deep.equal([
      { type: 'Visualization', name: 'Sales_By_Category', action: 'created', id: '1AKnew' },
    ]);
    const body = createAsset.firstCall.args[1] as Record<string, unknown>;
    expect(body).to.not.have.property('id');
    expect(body.workspace).to.deep.equal({ id: '1Dytgt', name: 'Sales' });
  });

  it('fails with what was and was not saved in the error data under --json', async () => {
    $$.SANDBOX.stub(TableauClient.prototype, 'findAsset').resolves(undefined);
    createAsset.rejects(new Error('Something broke.'));

    try {
      await run('--json');
      expect.fail('expected ImportFailedError');
    } catch (e) {
      expect((e as SfError).name).to.equal('ImportFailedError');
      expect((e as SfError).data).to.deep.equal({
        saved: [],
        notSaved: [{ type: 'Visualization', name: 'Sales_By_Category', action: 'create', reason: 'failed' }],
      });
      expect((e as SfError).exitCode).to.equal(1);
    }
  });

  it('exits 68 with the saved assets in the --json error when some were saved before the failure', async () => {
    const withViz2: Bundle = {
      ...bundle,
      assets: [
        bundle.assets[0],
        { ...bundle.assets[0], sourceId: '1AKsrc2', name: 'Sales_By_Region', definition: { name: 'Sales_By_Region' } },
      ],
    };
    await writeFile(file, JSON.stringify(withViz2));
    $$.SANDBOX.stub(TableauClient.prototype, 'findAsset').resolves(undefined);
    createAsset.onSecondCall().rejects(new Error('Something broke.'));
    try {
      await run('--json');
      expect.fail('expected ImportFailedError');
    } catch (e) {
      expect((e as SfError).exitCode).to.equal(68);
    }
    expect(process.exitCode).to.equal(68);
    expect(ux.logJson.firstCall.args[0]).to.deep.include({
      status: 68,
      name: 'ImportFailedError',
      data: {
        saved: [{ type: 'Visualization', name: 'Sales_By_Category', action: 'created', id: '1AKnew' }],
        notSaved: [{ type: 'Visualization', name: 'Sales_By_Region', action: 'create', reason: 'failed' }],
      },
    });
    process.exitCode = 0;
  });
});

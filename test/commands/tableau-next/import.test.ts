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
import { ImportJob, ImportJobAsset } from '../../../src/shared/metadataImport.js';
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

const viz = (extra: Partial<ImportJobAsset> = {}): ImportJobAsset => ({
  apiName: 'Sales_By_Category',
  type: 'Visualization',
  status: 'Succeeded',
  operation: 'Create',
  targetId: '1AKnew',
  ...extra,
});
const job = (status: string, assets: ImportJobAsset[], message?: string): ImportJob => ({
  jobId: 'JOB1',
  status,
  assets,
  ...(message ? { message } : {}),
});

describe('tableau-next import', () => {
  const $$ = new TestContext();
  const testOrg = new MockTestOrgData();
  let file: string;
  let ux: ReturnType<typeof stubSfCommandUx>;
  let start: sinon.SinonStub;
  let poll: sinon.SinonStub;

  beforeEach(async () => {
    await $$.stubAuths(testOrg);
    ux = stubSfCommandUx($$.SANDBOX);
    file = join(await mkdtemp(join(tmpdir(), 'tn-import-')), 'export.json');
    await writeFile(file, JSON.stringify(bundle));
    // The job is polled every 2 s; don't wait.
    const realSetTimeout = globalThis.setTimeout;
    $$.SANDBOX.stub(globalThis, 'setTimeout').callsFake((fn: () => void, ms?: number) =>
      realSetTimeout(fn, ms && ms >= 1000 ? 0 : ms)
    );
    $$.SANDBOX.stub(TableauClient.prototype, 'getAnalyticsVersion').resolves({ major: 68, patch: 17 });
    $$.SANDBOX.stub(TableauClient.prototype, 'findWorkspace').resolves({ id: '1Dytgt', name: 'Sales' });
    start = $$.SANDBOX.stub(TableauClient.prototype, 'startMetadataImport').resolves(job('Queued', []));
    poll = $$.SANDBOX.stub(TableauClient.prototype, 'getMetadataImport').resolves(job('Succeeded', [viz()]));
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

  it('imports through the API and returns what it did', async () => {
    const result = await run();

    expect(result).to.deep.equal({
      dryRun: false,
      assets: [{ type: 'Visualization', name: 'Sales_By_Category', action: 'created', id: '1AKnew' }],
    });
    expect(ux.table.calledOnce).to.be.true;
    expect(start.firstCall.args[1]).to.deep.equal({
      targetWorkspaceIdOrApiName: '1Dytgt',
      conflictMode: 'CreateOnly',
      validateOnly: false,
    });
  });

  it('rejects the old --target-workspace name', async () => {
    try {
      await TableauNextImport.run(['--target-org', testOrg.username, '--target-workspace', 'Sales', '--file', file]);
      expect.fail('expected a flag error');
    } catch (e) {
      expect((e as Error).message).to.include('--target-workspace');
    }
    expect(start.called).to.be.false;
  });

  it('rejects the removed --no-prompt', async () => {
    try {
      await run('--no-prompt');
      expect.fail('expected a flag error');
    } catch (e) {
      expect((e as Error).message).to.include('--no-prompt');
    }
    expect(start.called).to.be.false;
  });

  it('validates only on --dry-run and says nothing was written', async () => {
    poll.resolves(job('Succeeded', [viz({ status: 'WouldCreate', operation: null, targetId: null })]));

    const result = await run('--dry-run');

    expect(result.dryRun).to.be.true;
    expect(result.assets[0].action).to.equal('would-create');
    expect(start.firstCall.args[1]).to.include({ validateOnly: true });
    expect(ux.log.args.flat()).to.include(
      'Dry run: nothing was written. Run the same command without --dry-run to import.'
    );
  });

  it('sends Upsert with --overwrite and reports an update', async () => {
    poll.resolves(job('Succeeded', [viz({ operation: 'Update', targetId: '1AKold' })]));

    const result = await run('--overwrite');

    expect(result.assets[0]).to.include({ action: 'updated', id: '1AKold' });
    expect(start.firstCall.args[1]).to.include({ conflictMode: 'Upsert' });
  });

  it('reports would-update on --dry-run --overwrite', async () => {
    poll.resolves(job('Succeeded', [viz({ status: 'WouldUpdate', operation: null, targetId: null })]));

    const result = await run('--dry-run', '--overwrite');

    expect(result).to.deep.equal({
      dryRun: true,
      assets: [{ type: 'Visualization', name: 'Sales_By_Category', action: 'would-update' }],
    });
  });

  it('fails with AssetsExistError, listing the asset, when it exists and --overwrite is missing', async () => {
    poll.resolves(
      job('Failed', [viz({ status: 'Failed', operation: null, targetId: null, errorCode: 'AssetExists' })])
    );

    try {
      await run('--json');
      expect.fail('expected AssetsExistError');
    } catch (e) {
      expect((e as SfError).name).to.equal('AssetsExistError');
      expect((e as SfError).message).to.include('Visualization Sales_By_Category');
      expect((e as SfError).actions?.[0]).to.include('--overwrite');
    }
  });

  it('sends a zip file as it is', async () => {
    file = join(await mkdtemp(join(tmpdir(), 'tn-import-')), 'export_20261008T221500Z.zip');
    const zip = await buildServerZip([{ type: 'Visualization', apiName: 'Sales_By_Category' }], {
      exportVersion: '68.07',
    });
    await writeFile(file, zip);

    const result = await run();

    expect(result.assets).to.deep.equal([
      { type: 'Visualization', name: 'Sales_By_Category', action: 'created', id: '1AKnew' },
    ]);
    expect((start.firstCall.args[0] as Buffer).equals(zip)).to.be.true;
  });

  it('fails with what was and was not saved in the error data under --json', async () => {
    poll.resolves(
      job('Failed', [
        viz({
          status: 'Failed',
          operation: null,
          targetId: null,
          errorCode: 'ImportFailed',
          message: 'Something broke.',
        }),
      ])
    );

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
    const two: Bundle = {
      ...bundle,
      assets: [
        bundle.assets[0],
        { ...bundle.assets[0], sourceId: '1AKsrc2', name: 'Sales_By_Region', definition: { name: 'Sales_By_Region' } },
      ],
    };
    await writeFile(file, JSON.stringify(two));
    poll.resolves(
      job('Failed', [
        viz(),
        viz({
          apiName: 'Sales_By_Region',
          status: 'Failed',
          operation: null,
          targetId: null,
          errorCode: 'ImportFailed',
        }),
      ])
    );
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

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
import { expect } from 'chai';
import sinon from 'sinon';
import { SfError } from '@salesforce/core';
import { Bundle, BundleAsset } from '../../src/shared/bundle.js';
import { importBundle, ImportOptions } from '../../src/shared/importer.js';
import { ImportApiError, ImportJob, ImportJobAsset } from '../../src/shared/metadataImport.js';
import { TableauClient } from '../../src/shared/tableauClient.js';
import { buildServerZip } from './zipFixture.js';

const viz: BundleAsset = {
  type: 'Visualization',
  name: 'Sales_By_Category',
  label: 'Sales by Category',
  dependencies: [{ type: 'SemanticModel', name: 'Superstore_Sales' }],
  definition: { name: 'Sales_By_Category' },
};
const dashboard: BundleAsset = {
  type: 'Dashboard',
  name: 'Superstore_Dashboard',
  label: 'Superstore',
  dependencies: [{ type: 'Visualization', name: 'Sales_By_Category' }],
  definition: { name: 'Superstore_Dashboard' },
};
const model: BundleAsset = {
  type: 'SemanticModel',
  name: 'Superstore_Sales',
  label: 'Superstore Sales',
  dependencies: [],
  definition: { apiName: 'Superstore_Sales' },
};

const bundle = (assets: BundleAsset[], exportedAtVersion = '68.17'): Bundle => ({
  formatVersion: 1,
  exportedAt: '2026-10-08T00:00:00.000Z',
  exportedAtVersion,
  assets,
});

const ok = (a: BundleAsset, extra: Partial<ImportJobAsset> = {}): ImportJobAsset => ({
  apiName: a.name,
  type: a.type,
  status: 'Succeeded',
  operation: 'Create',
  targetId: `id_${a.name}`,
  ...extra,
});
const job = (status: string, assets: ImportJobAsset[], extra: Partial<ImportJob> = {}): ImportJob => ({
  jobId: 'JOB1',
  status,
  assets,
  ...extra,
});

describe('importBundle', () => {
  let client: sinon.SinonStubbedInstance<TableauClient>;
  let options: ImportOptions;
  let clock: number;

  beforeEach(async () => {
    clock = 0;
    client = sinon.createStubInstance(TableauClient);
    Object.defineProperty(client, 'username', { value: 'me@tgt.example' });
    client.getAnalyticsVersion.resolves({ major: 68, patch: 17 });
    client.findWorkspace.resolves({ id: '1Dytgt', name: 'Tgt_WS' });
    client.startMetadataImport.resolves(job('Queued', []));
    options = {
      zip: await buildServerZip([{ type: 'Visualization', apiName: 'Sales_By_Category' }]),
      destinationWorkspace: 'Tgt_WS',
      dryRun: false,
      overwrite: false,
      debug: () => {},
      timing: {
        sleep: async (ms) => {
          clock += ms;
        },
        now: () => clock,
      },
    };
  });

  const failure = async (b: Bundle, o: ImportOptions = options): Promise<SfError> => {
    try {
      await importBundle(client, b, o);
    } catch (e) {
      return e as SfError;
    }
    throw new Error('expected the import to fail');
  };

  describe('what is sent', () => {
    it('sends a zip as it is, with the workspace id and the default options', async () => {
      client.getMetadataImport.resolves(job('Succeeded', [ok(viz)]));
      const zip = await buildServerZip([{ type: 'Visualization', apiName: 'Sales_By_Category' }], {
        exportVersion: '68.17',
      });

      await importBundle(client, bundle([viz]), { ...options, zip });

      const [sent, request, version] = client.startMetadataImport.firstCall.args;
      expect(sent).to.equal(zip);
      expect(request).to.deep.equal({
        targetWorkspaceIdOrApiName: '1Dytgt',
        conflictMode: 'CreateOnly',
        validateOnly: false,
      });
      expect(version).to.deep.equal({ major: 68, patch: 17 });
    });

    for (const [dryRun, overwrite, conflictMode] of [
      [true, false, 'CreateOnly'],
      [true, true, 'Upsert'],
      [false, true, 'Upsert'],
    ] as const) {
      it(`maps dryRun=${String(dryRun)} overwrite=${String(
        overwrite
      )} to validateOnly and ${conflictMode}`, async () => {
        client.getMetadataImport.resolves(
          job('Succeeded', [{ ...ok(viz), status: dryRun ? 'WouldCreate' : 'Succeeded' }])
        );
        await importBundle(client, bundle([viz]), { ...options, dryRun, overwrite });
        expect(client.startMetadataImport.firstCall.args[1]).to.include({ conflictMode, validateOnly: dryRun });
      });
    }

    it('omits applyShares from the request by default', async () => {
      client.getMetadataImport.resolves(job('Succeeded', [ok(viz)]));
      await importBundle(client, bundle([viz]), options);
      expect(client.startMetadataImport.firstCall.args[1]).to.not.have.property('applyShares');
    });

    it('passes applyShares=true to the API when the option is set', async () => {
      client.getMetadataImport.resolves(job('Succeeded', [ok(viz)]));
      await importBundle(client, bundle([viz]), { ...options, applyShares: true });
      expect(client.startMetadataImport.firstCall.args[1]).to.include({ applyShares: true });
    });

    it('calls the API at the target version, capped by --api-version', async () => {
      client.getAnalyticsVersion.resolves({ major: 69, patch: 2 });
      client.getMetadataImport.resolves(job('Succeeded', [ok(viz)]));
      await importBundle(client, bundle([viz]), { ...options, apiVersion: '68.0' });
      expect(client.startMetadataImport.firstCall.args[2]).to.deep.equal({ major: 68, patch: 0 });
    });
  });

  describe('share preview', () => {
    const preview = {
      resolvedUsers: [{ id: '005' }],
      resolvedGroups: [],
      unresolvedUsers: [{ email: 'missing@x.com', reason: 'NotFound' }],
      unresolvedGroupDeveloperNames: [],
      truncated: false,
    };

    it('passes sharePreview through on dry-run results when applyShares is set', async () => {
      client.getMetadataImport.resolves(
        job('Succeeded', [{ ...ok(viz), status: 'WouldCreate', sharePreview: preview }])
      );
      const [result] = await importBundle(client, bundle([viz]), { ...options, dryRun: true, applyShares: true });
      expect(result.sharePreview).to.deep.equal(preview);
    });

    it('omits sharePreview on the result when applyShares is not set', async () => {
      client.getMetadataImport.resolves(
        job('Succeeded', [{ ...ok(viz), status: 'WouldCreate', sharePreview: preview }])
      );
      const [result] = await importBundle(client, bundle([viz]), { ...options, dryRun: true });
      expect(result).to.not.have.property('sharePreview');
    });

    it('passes a null sharePreview through when applyShares is set (asset with no shares)', async () => {
      client.getMetadataImport.resolves(job('Succeeded', [{ ...ok(viz), status: 'WouldCreate', sharePreview: null }]));
      const [result] = await importBundle(client, bundle([viz]), { ...options, dryRun: true, applyShares: true });
      expect(result.sharePreview).to.equal(null);
    });
  });

  describe('checks before sending', () => {
    it("doesn't check the target's patch: a dev org reports only its release, and the API checks the rest", async () => {
      client.getAnalyticsVersion.resolves({ major: 68, patch: 0 });
      client.getMetadataImport.resolves(job('Succeeded', [ok(viz)]));
      await importBundle(client, bundle([viz], '68.00'), options);
      expect(client.startMetadataImport.calledOnce).to.equal(true);
    });

    it('refuses an --api-version below the first release with the API', async () => {
      const e = await failure(bundle([viz]), { ...options, apiVersion: '67.0' });
      expect(e.name).to.equal('ApiVersionTooLowError');
      expect(client.getAnalyticsVersion.called).to.equal(false);
    });

    it('refuses an --api-version below the file version', async () => {
      const e = await failure(bundle([viz], '69.00'), { ...options, apiVersion: '68.0' });
      expect(e.name).to.equal('ApiVersionBelowFileError');
    });

    it('refuses a file newer than the target', async () => {
      const e = await failure(bundle([viz], '68.18'));
      expect(e.name).to.equal('TargetVersionTooLowError');
      expect(e.message).to.include('68.18').and.include('68.17');
    });

    it('refuses a workspace lookup without an id, and sends nothing', async () => {
      client.findWorkspace.resolves({ name: 'Tgt_WS' });
      expect((await failure(bundle([viz]))).name).to.equal('UnexpectedImportResponseError');
      expect(client.startMetadataImport.called).to.equal(false);
    });

    it('refuses a missing workspace, and sends nothing', async () => {
      client.findWorkspace.resolves(undefined);
      const e = await failure(bundle([viz]));
      expect(e.name).to.equal('WorkspaceNotFoundError');
      expect(e.message).to.include('Tgt_WS');
      expect(client.startMetadataImport.called).to.equal(false);
    });

    it('turns an access denial on the workspace lookup into WorkspaceAccessDeniedError', async () => {
      client.findWorkspace.rejects(Object.assign(new Error('nope'), { errorCode: 'INSUFFICIENT_ACCESS' }));
      expect((await failure(bundle([viz]))).name).to.equal('WorkspaceAccessDeniedError');
    });

    it('refuses a file with more than 200 assets, before any call', async () => {
      const many = Array.from({ length: 201 }, (_, i) => ({ ...viz, name: `Viz_${i}` }));
      const e = await failure(bundle(many));
      expect(e.name).to.equal('ImportFileTooLargeError');
      expect(e.message).to.include('201 assets');
      expect(client.getAnalyticsVersion.called).to.equal(false);
    });

    it('refuses a zip over 10 MB', async () => {
      const e = await failure(bundle([viz]), { ...options, zip: Buffer.alloc(10 * 1024 * 1024 + 1) });
      expect(e.name).to.equal('ImportFileTooLargeError');
    });
  });

  describe('the job', () => {
    it('waits for the job: Queued, then Running, then Succeeded, backing off between looks', async () => {
      client.getMetadataImport
        .onCall(0)
        .resolves(job('Running', [{ ...ok(viz), status: 'Pending' }]))
        .onCall(1)
        .resolves(job('Running', [{ ...ok(viz), status: 'Running' }]))
        .onCall(2)
        .resolves(job('Succeeded', [ok(viz)]));
      const sleeps: number[] = [];
      const progress: string[] = [];

      const results = await importBundle(client, bundle([viz]), {
        ...options,
        progress: (m) => progress.push(m),
        timing: {
          ...options.timing,
          sleep: async (ms) => {
            sleeps.push(ms);
            clock += ms;
          },
        },
      });

      expect(results).to.deep.equal([
        { type: 'Visualization', name: 'Sales_By_Category', action: 'created', id: 'id_Sales_By_Category' },
      ]);
      expect(sleeps).to.deep.equal([2000, 3000, 4500]);
      expect(client.getMetadataImport.firstCall.args[0]).to.equal('JOB1');
      expect(progress.at(-1)).to.include('Succeeded');
    });

    it('stops waiting after the timeout and says which job to look at', async () => {
      client.getMetadataImport.resolves(job('Running', []));
      const e = await failure(bundle([viz]));
      expect(e.name).to.equal('ImportTimeoutError');
      expect(e.message).to.include('JOB1').and.include('10 minutes');
    });

    it('ends the wait on a final status it does not know, and reports the job message', async () => {
      client.getMetadataImport.resolves(job('Cancelled', [], { message: 'The job was cancelled.' }));
      const e = await failure(bundle([viz]));
      expect(e.name).to.equal('ImportFailedError');
      expect(e.message).to.include('The job was cancelled');
      expect(client.getMetadataImport.callCount).to.equal(1);
    });

    it('says the job may still be running when a poll fails, and names the job', async () => {
      client.getMetadataImport.rejects(
        new ImportApiError('UNEXPECTED_RESPONSE', 'The import API did not return a job.')
      );
      const e = await failure(bundle([viz]));
      expect(e.name).to.equal('ImportPollFailedError');
      expect(e.message).to.include('JOB1').and.include('may still be running');
    });

    it('shows the job id in the progress line', async () => {
      client.getMetadataImport.resolves(job('Succeeded', [ok(viz)]));
      const progress: string[] = [];
      await importBundle(client, bundle([viz]), { ...options, progress: (m) => progress.push(m) });
      expect(progress.at(-1)).to.include('JOB1 (Succeeded)');
    });

    it('does not retry while the server runs another import: it reports the server message', async () => {
      client.startMetadataImport.rejects(new ImportApiError('LIMIT_EXCEEDED', 'An import is already running.'));
      const e = await failure(bundle([viz]));
      expect(e.name).to.equal('ImportLimitExceededError');
      expect(e.message).to.include('An import is already running');
      expect(client.startMetadataImport.callCount).to.equal(1);
    });

    it('reports a closed gate as ImportNotEnabledError, and does not retry', async () => {
      client.startMetadataImport.rejects(new ImportApiError('RESOURCE_NOT_FOUND', 'Not found'));
      const e = await failure(bundle([viz]));
      expect(e.name).to.equal('ImportNotEnabledError');
      expect(client.startMetadataImport.callCount).to.equal(1);
    });

    it('shows INVALID_INPUT as the server wrote it', async () => {
      client.startMetadataImport.rejects(
        new ImportApiError('INVALID_INPUT', "The payload for dashboard 'D' isn't valid.")
      );
      const e = await failure(bundle([viz]));
      expect(e.name).to.equal('ImportRejectedError');
      expect(e.message).to.include("The payload for dashboard 'D' isn't valid.");
    });
  });

  describe('the result', () => {
    it('lists the assets in import order, as created with their target ids', async () => {
      client.getMetadataImport.resolves(job('Succeeded', [ok(dashboard), ok(viz), ok(model)]));
      const results = await importBundle(client, bundle([dashboard, viz, model]), options);
      expect(results.map((r) => `${r.action} ${r.type} ${r.name} ${r.id ?? ''}`)).to.deep.equal([
        'created SemanticModel Superstore_Sales id_Superstore_Sales',
        'created Visualization Sales_By_Category id_Sales_By_Category',
        'created Dashboard Superstore_Dashboard id_Superstore_Dashboard',
      ]);
    });

    it('reports an Update operation as updated', async () => {
      client.getMetadataImport.resolves(job('Succeeded', [ok(viz, { operation: 'Update' })]));
      const results = await importBundle(client, bundle([viz]), { ...options, overwrite: true });
      expect(results[0]).to.include({ action: 'updated', id: 'id_Sales_By_Category' });
    });

    it('reports a dry run as would-create and would-update, with no ids', async () => {
      client.getMetadataImport.resolves(
        job('Succeeded', [
          { apiName: viz.name, type: viz.type, status: 'WouldCreate' },
          { apiName: dashboard.name, type: dashboard.type, status: 'WouldUpdate' },
        ])
      );
      const results = await importBundle(client, bundle([viz, dashboard]), {
        ...options,
        dryRun: true,
        overwrite: true,
      });
      expect(results).to.deep.equal([
        { type: 'Visualization', name: 'Sales_By_Category', action: 'would-create' },
        { type: 'Dashboard', name: 'Superstore_Dashboard', action: 'would-update' },
      ]);
    });

    it('adds the references the file lists, and none the file does not', async () => {
      client.getMetadataImport.resolves(
        job('Succeeded', [
          ok(viz),
          {
            apiName: 'Shared_Model',
            type: 'SemanticModel',
            status: 'Succeeded',
            operation: 'Reference',
            targetId: '2SMx',
          },
          {
            apiName: 'Other_Model',
            type: 'SemanticModel',
            status: 'Succeeded',
            operation: 'AlreadyReferenced',
            targetId: '2SMy',
          },
        ])
      );
      const withRefs: Bundle = {
        ...bundle([viz]),
        workspace: {
          name: 'Src_WS',
          label: 'Src',
          referenced: [
            { type: 'SemanticModel', name: 'Shared_Model' },
            { type: 'SemanticModel', name: 'Other_Model' },
          ],
        },
      };
      client.getMetadataImport.resolves(
        job('Succeeded', [
          ok(viz),
          {
            apiName: 'Shared_Model',
            type: 'SemanticModel',
            status: 'Succeeded',
            operation: 'Reference',
            targetId: '2SMx',
          },
          {
            apiName: 'Other_Model',
            type: 'SemanticModel',
            status: 'Succeeded',
            operation: 'AlreadyReferenced',
            targetId: '2SMy',
          },
          // The model the visualization uses: the server reports it, but the file doesn't list it.
          {
            apiName: 'Used_Model',
            type: 'SemanticModel',
            status: 'Succeeded',
            operation: 'Reference',
            targetId: '2SMz',
          },
        ])
      );
      const results = await importBundle(client, withRefs, options);
      expect(results.slice(1)).to.deep.equal([
        { type: 'SemanticModel', name: 'Shared_Model', action: 'referenced', id: '2SMx' },
        { type: 'SemanticModel', name: 'Other_Model', action: 'already-referenced', id: '2SMy' },
      ]);
    });

    it('fails on an asset that is not Succeeded in a job that succeeded', async () => {
      client.getMetadataImport.resolves(job('Succeeded', [ok(viz, { status: 'Skipped' })]));
      const e = await failure(bundle([viz]));
      expect(e.name).to.equal('UnexpectedImportResponseError');
      expect(e.message).to.include('Skipped');
    });

    it('does not take a WouldCreate for a created asset in a real run', async () => {
      client.getMetadataImport.resolves(job('Succeeded', [ok(viz, { status: 'WouldCreate' })]));
      expect((await failure(bundle([viz]))).name).to.equal('UnexpectedImportResponseError');
    });

    it('fails on a job that has no result for an asset of the file', async () => {
      client.getMetadataImport.resolves(job('Succeeded', []));
      const e = await failure(bundle([viz]));
      expect(e.name).to.equal('UnexpectedImportResponseError');
    });
  });

  describe('a failed job that wrote nothing', () => {
    const failed = (
      a: BundleAsset,
      errorCode: string,
      message?: string,
      extra: Partial<ImportJobAsset> = {}
    ): ImportJobAsset => ({
      apiName: a.name,
      type: a.type,
      status: 'Failed',
      errorCode,
      ...(message ? { message } : {}),
      ...extra,
    });
    const run = async (assets: ImportJobAsset[], b: Bundle = bundle([dashboard])): Promise<SfError> => {
      client.getMetadataImport.resolves(job('Failed', assets));
      return failure(b);
    };

    it('AssetExists: AssetsExistError listing the assets and the workspace', async () => {
      const e = await run([failed(dashboard, 'AssetExists')]);
      expect(e.name).to.equal('AssetsExistError');
      expect(e.message).to.include('Dashboard Superstore_Dashboard').and.include('Tgt_WS');
      expect(e.exitCode).to.equal(1);
    });

    it('AssetInOtherWorkspace: AssetInOtherWorkspaceError', async () => {
      const e = await run([failed(dashboard, 'AssetInOtherWorkspace')]);
      expect(e.name).to.equal('AssetInOtherWorkspaceError');
      expect(e.message).to.include('Dashboard Superstore_Dashboard');
    });

    it('MissingDependencies: MissingDependenciesError with the server detail', async () => {
      const e = await run(
        [failed(viz, 'MissingDependencies', 'SemanticModel Superstore_Sales not found')],
        bundle([viz])
      );
      expect(e.name).to.equal('MissingDependenciesError');
      expect(e.message).to.include('SemanticModel Superstore_Sales');
    });

    it('MissingDataObjects: MissingDataObjectsError naming the objects that are missing', async () => {
      const e = await run(
        [
          failed(model, 'MissingDataObjects', undefined, {
            dataCloudDependencies: [
              { name: 'Sales_dlm', type: 'Dmo', found: false },
              { name: 'Fine_dlm', type: 'Dmo', found: true },
            ],
          }),
        ],
        bundle([model])
      );
      expect(e.name).to.equal('MissingDataObjectsError');
      expect(e.message).to.include('Sales_dlm').and.not.include('Fine_dlm');
    });

    it('DataspaceMismatch: DataspaceMismatchError naming the dataspace', async () => {
      const e = await run(
        [
          failed(model, 'DataspaceMismatch', undefined, {
            dataCloudDependencies: [{ name: 'Retail', type: 'Dataspace', found: false }],
          }),
        ],
        bundle([model])
      );
      expect(e.name).to.equal('DataspaceMismatchError');
      expect(e.message).to.include('Retail');
    });

    it('a missing referenced asset: MissingReferencedAssetsError', async () => {
      const e = await run([failed(model, 'MissingReferencedAssets', 'SemanticModel Shared_Model')], bundle([model]));
      expect(e.name).to.equal('MissingReferencedAssetsError');
      expect(e.message).to.include('Shared_Model');
    });

    it('AccessDenied: AccessDeniedError', async () => {
      const e = await run([failed(dashboard, 'AccessDenied', 'No Edit access.')]);
      expect(e.name).to.equal('AccessDeniedError');
      expect(e.message).to.include('No Edit access');
    });

    it('ImportFailed and any other code: ImportFailedError with the server message', async () => {
      for (const code of ['ImportFailed', 'SomethingNew']) {
        // eslint-disable-next-line no-await-in-loop
        const e = await run([failed(dashboard, code, 'Boom.')]);
        expect(e.name).to.equal('ImportFailedError');
        expect(e.message).to.include('Boom');
      }
    });

    it('a failed asset with no code and no message: says the API gave no reason, suggests the asset exists, and what to try', async () => {
      const e = await run([failed(dashboard, '')]);
      expect(e.name).to.equal('ImportFailedError');
      expect(e.message).to.include('did not say why').and.to.include(dashboard.name).and.to.include('already exists');
      expect(e.message).to.not.include('unknown error');
      expect(e.actions?.join('\n'))
        .to.include('--dry-run --overwrite')
        .and.to.include('/services/data/v68.0/app-assets/action/metadata-import/JOB1');
    });

    it('every failure names the job and carries its id in the error data', async () => {
      for (const code of ['AssetExists', 'AccessDenied', 'SomethingNew', '']) {
        // eslint-disable-next-line no-await-in-loop
        const e = await run([failed(dashboard, code, 'Boom.')]);
        expect(e.message, code).to.include('Import job id: JOB1');
        expect((e.data as { jobId: string }).jobId, code).to.equal('JOB1');
      }
    });

    it('a failed job with no failed asset uses the job message', async () => {
      client.getMetadataImport.resolves(job('Failed', [], { message: 'The job was cancelled.' }));
      const e = await failure(bundle([dashboard]));
      expect(e.name).to.equal('ImportFailedError');
      expect(e.message).to.include('The job was cancelled');
    });

    it('a failed dry run is an ordinary failure, even if the job lists succeeded assets', async () => {
      client.getMetadataImport.resolves(
        job('Failed', [{ ...ok(viz), status: 'WouldCreate' }, failed(dashboard, 'AssetExists')])
      );
      const e = await failure(bundle([viz, dashboard]), { ...options, dryRun: true });
      expect(e.name).to.equal('AssetsExistError');
      expect(e.exitCode).to.equal(1);
    });
  });

  describe('a failed job that wrote some assets', () => {
    it('exits 68 and lists what was saved and what was not, in the message and in data', async () => {
      client.getMetadataImport.resolves(
        job('Failed', [
          ok(model),
          { apiName: viz.name, type: viz.type, status: 'Failed', errorCode: 'ImportFailed', message: 'Boom.' },
          { apiName: dashboard.name, type: dashboard.type, status: 'Skipped' },
        ])
      );

      const e = await failure(bundle([model, viz, dashboard]));

      expect(e.name).to.equal('ImportFailedError');
      expect(e.exitCode).to.equal(68);
      expect(e.message).to.include('Boom');
      expect(e.message).to.include('SemanticModel Superstore_Sales (created, id_Superstore_Sales)');
      expect(e.message).to.include('Visualization Sales_By_Category (create failed)');
      expect(e.message).to.include('Dashboard Superstore_Dashboard (create not attempted)');
      expect(e.actions?.join('\n')).to.include('--overwrite');
      expect(e.data).to.deep.equal({
        saved: [{ type: 'SemanticModel', name: 'Superstore_Sales', action: 'created', id: 'id_Superstore_Sales' }],
        notSaved: [
          { type: 'Visualization', name: 'Sales_By_Category', action: 'create', reason: 'failed' },
          { type: 'Dashboard', name: 'Superstore_Dashboard', action: 'create', reason: 'not-attempted' },
        ],
        jobId: 'JOB1',
      });
    });

    it('matches a type the server writes in another casing, so an asset is not both saved and not saved', async () => {
      client.getMetadataImport.resolves(
        job('Failed', [
          ok(model, { type: 'SEMANTIC_MODEL' }),
          { apiName: viz.name, type: viz.type, status: 'Failed', errorCode: 'ImportFailed' },
        ])
      );
      const e = await failure(bundle([model, viz]));
      expect((e.data as { saved: unknown[] }).saved).to.deep.equal([
        { type: 'SemanticModel', name: 'Superstore_Sales', action: 'created', id: 'id_Superstore_Sales' },
      ]);
      expect((e.data as { notSaved: Array<{ name: string }> }).notSaved.map((a) => a.name)).to.deep.equal([
        'Sales_By_Category',
      ]);
    });

    it('warns that the target mixes versions when an update was saved', async () => {
      client.getMetadataImport.resolves(
        job('Failed', [
          ok(model, { operation: 'Update' }),
          { apiName: viz.name, type: viz.type, status: 'Failed', errorCode: 'ImportFailed' },
        ])
      );
      const e = await failure(bundle([model, viz]), { ...options, overwrite: true });
      expect(e.message).to.include('(updated, id_Superstore_Sales)');
      expect(e.message).to.include('now have the file');
    });
  });
});

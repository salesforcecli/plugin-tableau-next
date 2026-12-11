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
import { isNotFound, TableauClient } from '../../src/shared/tableauClient.js';

const viz: BundleAsset = {
  type: 'Visualization',
  sourceId: '1AKsrc',
  name: 'Sales_By_Category',
  label: 'Sales by Category',
  dependencies: [{ type: 'SemanticModel', name: 'Superstore_Sales' }],
  definition: {
    name: 'Sales_By_Category',
    workspace: { id: '1Dysrc', name: 'Src_WS' },
    dataSource: { id: '2SMsrc', name: 'Superstore_Sales', type: 'SemanticModel' },
  },
};

const dashboard: BundleAsset = {
  type: 'Dashboard',
  sourceId: '0FKsrc',
  name: 'Superstore_Dashboard',
  label: 'Superstore',
  dependencies: [{ type: 'Visualization', name: 'Sales_By_Category' }],
  definition: {
    name: 'Superstore_Dashboard',
    widgets: {
      visualization_1: {
        type: 'visualization',
        name: 'visualization_1',
        source: { id: '1AKsrc', name: 'Sales_By_Category' },
      },
    },
  },
};

const model: BundleAsset = {
  type: 'SemanticModel',
  sourceId: '2SMsrc',
  name: 'Superstore_Sales',
  label: 'Superstore Sales',
  dependencies: [{ type: 'SemanticModel', name: 'Base_SDM' }],
  definition: { apiName: 'Superstore_Sales', workspaceId: '1Dysrc', baseModels: [{ apiName: 'Base_SDM' }] },
};

const baseModel: BundleAsset = {
  ...model,
  sourceId: '2SMbasesrc',
  name: 'Base_SDM',
  dependencies: [],
  definition: { apiName: 'Base_SDM' },
};

const withTables = (semanticDataObjects: object[]): BundleAsset => ({
  ...baseModel,
  definition: { apiName: 'Base_SDM', semanticDataObjects },
});

const bundle = (assets: BundleAsset[], exportedAtVersion = '68.00'): Bundle => ({
  formatVersion: 1,
  exportedAt: '2026-10-08T00:00:00.000Z',
  source: { orgId: '00Dsrc', instanceUrl: 'https://src', analyticsVersion: '68.07' },
  exportedAtVersion,
  assets,
});

describe('importBundle', () => {
  let client: sinon.SinonStubbedInstance<TableauClient>;
  let options: ImportOptions;

  beforeEach(() => {
    client = sinon.createStubInstance(TableauClient);
    client.getAnalyticsVersion.resolves({ major: 68, patch: 0 });
    client.findWorkspace.resolves({ id: '1Dytgt', name: 'Tgt_WS' });
    client.getWorkspaceAssets.resolves(
      new Map([
        ['1AKtgt', 'Created'],
        ['0FKtgt', 'Created'],
      ])
    );
    client.findSemanticModel.resolves({ id: '2SMtgt', name: 'Superstore_Sales' });
    client.findAsset.resolves(undefined);
    client.createAsset.resolves({ id: 'NEW' });
    client.updateAsset.resolves({ id: 'UPD' });
    client.createSemanticModel.resolves({ id: '2SMnew' });
    client.updateSemanticModel.resolves({ id: '2SMupd' });
    options = {
      destinationWorkspace: 'Tgt_WS',
      dryRun: false,
      overwrite: false,
      log: () => {},
    };
  });

  it('creates a viz with destination workspace and semantic model ids', async () => {
    const results = await importBundle(client, bundle([viz]), options);

    expect(results).to.deep.equal([{ type: 'Visualization', name: 'Sales_By_Category', action: 'created', id: 'NEW' }]);
    const [type, body, version] = client.createAsset.firstCall.args;
    expect(type).to.equal('Visualization');
    expect(version).to.deep.equal({ major: 68, patch: 0 });
    expect(body.workspace).to.deep.equal({ id: '1Dytgt', name: 'Tgt_WS' });
    expect((body.dataSource as { id: string }).id).to.equal('2SMtgt');
    expect((viz.definition.dataSource as { id: string }).id).to.equal('2SMsrc'); // input not mutated
  });

  it('points dashboard widgets at the target viz id', async () => {
    client.findAsset.withArgs('Visualization', 'Sales_By_Category').resolves({ id: '1AKtgt' });

    await importBundle(client, bundle([dashboard]), options);

    const body = client.createAsset.firstCall.args[1] as any; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(body.workspaceIdOrApiName).to.equal('Tgt_WS');
    expect(body.widgets.visualization_1.source).to.deep.equal({ id: '1AKtgt', name: 'Sales_By_Category' });
  });

  it('uses ids of visualizations saved earlier in the same import', async () => {
    client.createAsset.withArgs('Visualization').resolves({ id: '1AKnew' });

    await importBundle(client, bundle([dashboard, viz]), options);

    expect(client.createAsset.firstCall.args[0]).to.equal('Visualization');
    const body = client.createAsset.secondCall.args[1] as any; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(body.widgets.visualization_1.source.id).to.equal('1AKnew');
  });

  it('matches names case-insensitively, as the server does', async () => {
    client.createAsset.withArgs('Visualization').resolves({ id: '1AKnew' });
    const shouting: BundleAsset = {
      ...dashboard,
      dependencies: [{ type: 'Visualization', name: 'SALES_BY_CATEGORY' }],
      definition: {
        ...dashboard.definition,
        widgets: {
          visualization_1: { type: 'visualization', name: 'visualization_1', source: { name: 'sales_by_category' } },
        },
      },
    };

    await importBundle(client, bundle([viz, shouting]), options);

    const body = client.createAsset.secondCall.args[1] as any; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(body.widgets.visualization_1.source.id).to.equal('1AKnew');
  });

  it('fails before writing when a dependency is missing', async () => {
    client.findSemanticModel.resolves(undefined);

    await expectError(
      importBundle(client, bundle([viz]), options),
      'MissingDependenciesError',
      /SemanticModel Superstore_Sales/
    );
    expect(client.createAsset.called).to.be.false;
  });

  it('explains a permission failure and says what was already saved', async () => {
    client.createAsset.withArgs('Visualization').resolves({ id: '1AKnew' });
    client.createAsset
      .withArgs('Dashboard')
      .rejects(new Error('Access denied because user does not have userCanCreateTableauDashboard'));

    await expectError(
      importBundle(client, bundle([dashboard, viz]), options),
      'AccessDeniedError',
      /permission to create Dashboard "Superstore_Dashboard".*\nSaved before the failure:\n {2}- Visualization Sales_By_Category \(created, 1AKnew\)\nNot saved:\n {2}- Dashboard Superstore_Dashboard \(create failed\)$/
    );
  });

  it('fails a file with a Data App before any lookup or write', async () => {
    const app: BundleAsset = {
      type: 'DataApp',
      name: 'Sales_App',
      label: 'Sales App',
      dependencies: [{ type: 'SemanticModel', name: 'Superstore_Sales' }],
      definition: { name: 'Sales_App', files: {} },
    };

    let error: unknown;
    try {
      await importBundle(client, bundle([model, app]), options);
    } catch (e) {
      error = e;
    }

    expect(error).to.be.instanceOf(SfError);
    expect((error as SfError).message).to.include('Sales_App');
    expect(client.getAnalyticsVersion.called).to.be.false;
    expect(client.createSemanticModel.called).to.be.false;
    expect(client.createAsset.called).to.be.false;
  });

  it('fails a file whose workspace only references a Data App', async () => {
    const withRef: Bundle = {
      ...bundle([model]),
      workspace: { name: 'Src_WS', label: 'Src', referenced: [{ type: 'DataApp', name: 'Other_App' }] },
    };

    let error: unknown;
    try {
      await importBundle(client, withRef, options);
    } catch (e) {
      error = e;
    }

    expect(error).to.be.instanceOf(SfError);
    expect((error as SfError).message).to.include('Other_App');
    expect(client.findAsset.called).to.be.false;
  });

  describe('after a partial import', () => {
    const fail = new Error('Widget visualization_1 is invalid.');

    it('lists what was saved, what failed and what was not attempted', async () => {
      client.findSemanticModel.withArgs('Base_SDM').resolves(undefined);
      client.findSemanticModel.withArgs('Superstore_Sales').resolves(undefined);
      client.createSemanticModel.onFirstCall().resolves({ id: '2SMbase' });
      client.createSemanticModel.onSecondCall().rejects(fail);

      const err = await caught(importBundle(client, bundle([dashboard, viz, model, baseModel]), options));

      expect(err.name).to.equal('ImportFailedError');
      expect(err.message).to.equal(
        [
          'Could not create SemanticModel "Superstore_Sales": Widget visualization_1 is invalid.',
          'Saved before the failure:',
          '  - SemanticModel Base_SDM (created, 2SMbase)',
          'Not saved:',
          '  - SemanticModel Superstore_Sales (create failed)',
          '  - Visualization Sales_By_Category (create not attempted)',
          '  - Dashboard Superstore_Dashboard (create not attempted)',
        ].join('\n')
      );
      expect(err.exitCode).to.equal(68);
      expect(err.data).to.deep.equal({
        saved: [{ type: 'SemanticModel', name: 'Base_SDM', action: 'created', id: '2SMbase' }],
        notSaved: [
          { type: 'SemanticModel', name: 'Superstore_Sales', action: 'create', reason: 'failed' },
          { type: 'Visualization', name: 'Sales_By_Category', action: 'create', reason: 'not-attempted' },
          { type: 'Dashboard', name: 'Superstore_Dashboard', action: 'create', reason: 'not-attempted' },
        ],
      });
      expect(err.actions).to.have.length(1);
      expect(err.actions?.[0]).to.match(
        /^Fix the cause, then run the same import again.*the rest are created or updated.*--overwrite.*--dry-run/
      );
      expect(client.createAsset.called).to.be.false;
    });

    it('keeps the permission actions and adds the re-run one', async () => {
      client.createAsset.withArgs('Visualization').resolves({ id: '1AKnew' });
      client.createAsset.withArgs('Dashboard').rejects(new Error('Access denied'));

      const err = await caught(importBundle(client, bundle([dashboard, viz]), options));

      expect(err.name).to.equal('AccessDeniedError');
      expect(err.actions).to.have.length(2);
      expect(err.actions?.[0]).to.match(/Ask an admin/);
      expect(err.actions?.[1]).to.match(/^Fix the cause, then run the same import again/);
    });

    it('says nothing was saved when the first of several fails, and offers no re-run advice', async () => {
      client.createAsset.withArgs('Visualization').rejects(fail);

      const err = await caught(importBundle(client, bundle([dashboard, viz]), options));

      expect(err.message).to.match(
        /\nSaved before the failure:\n {2}\(nothing\)\nNot saved:\n {2}- Visualization Sales_By_Category \(create failed\)\n {2}- Dashboard Superstore_Dashboard \(create not attempted\)$/
      );
      expect(err.data).to.have.property('saved').that.deep.equals([]);
      expect(err.exitCode).to.equal(1);
      expect(err.actions).to.equal(undefined);
    });

    it('says the target now mixes versions when something was updated before the failure', async () => {
      options.overwrite = true;
      client.findAsset.resolves({ id: '1AKtgt' });
      client.updateAsset.withArgs('Visualization').resolves({ id: '1AKtgt' });
      client.updateAsset.withArgs('Dashboard').rejects(fail);

      const err = await caught(importBundle(client, bundle([dashboard, viz]), options));

      expect(err.message).to.match(
        /\n {2}- Dashboard Superstore_Dashboard \(update failed\)\nThe updated assets now have the file's version\. The ones not saved are unchanged: those that already existed keep their previous version, which may not work with what was just updated, until you run the import again\.$/
      );
    });

    it('says updated semantic models were replaced in full', async () => {
      options.overwrite = true;
      client.findSemanticModel.resolves({ id: '2SMtgt', name: 'Superstore_Sales', workspaceId: '1Dytgt' });
      client.updateSemanticModel.resolves({ id: '2SMtgt' });
      client.findAsset.withArgs('Visualization', 'Sales_By_Category').resolves(undefined);
      client.createAsset.withArgs('Visualization').rejects(fail);

      const err = await caught(importBundle(client, bundle([viz, model, baseModel]), options));

      expect(err.message).to.match(
        /\nThe updated semantic models were replaced in full: definitions in the target org that aren't in the file were removed\.$/
      );
      expect(err.data)
        .to.have.property('saved')
        .that.deep.equals([
          { type: 'SemanticModel', name: 'Base_SDM', action: 'updated', id: '2SMtgt' },
          { type: 'SemanticModel', name: 'Superstore_Sales', action: 'updated', id: '2SMtgt' },
        ]);
    });

    it('does not mention replaced semantic models when none was updated', async () => {
      client.createAsset.withArgs('Visualization').resolves({ id: '1AKnew' });
      client.createAsset.withArgs('Dashboard').rejects(fail);

      const err = await caught(importBundle(client, bundle([dashboard, viz]), options));

      expect(err.message).to.not.include('replaced in full');
    });

    it('stops a retry without --overwrite before writing anything, listing what the failed run saved', async () => {
      // The failed run created the visualization; it is now in the destination workspace.
      client.findAsset.withArgs('Visualization', 'Sales_By_Category').resolves({ id: '1AKnew' });
      client.getWorkspaceAssets.resolves(new Map([['1AKnew', 'Created']]));

      await expectError(
        importBundle(client, bundle([dashboard, viz]), options),
        'AssetsExistError',
        /\n {2}- Visualization Sales_By_Category$/
      );
      expect(client.createAsset.called || client.updateAsset.called).to.be.false;
    });

    it('does not mention versions when everything saved before the failure was created', async () => {
      client.createAsset.withArgs('Visualization').resolves({ id: '1AKnew' });
      client.createAsset.withArgs('Dashboard').rejects(fail);

      const err = await caught(importBundle(client, bundle([dashboard, viz]), options));

      expect(err.message).to.not.include("file's version");
    });

    it('names an update that failed as an update', async () => {
      options.overwrite = true;
      client.findAsset.withArgs('Visualization', 'Sales_By_Category').resolves({ id: '1AKtgt' });
      client.updateAsset.withArgs('Visualization').rejects(fail);

      const err = await caught(importBundle(client, bundle([dashboard, viz]), options));

      expect(err.message).to.match(/^Could not update Visualization "Sales_By_Category"/);
      expect(err.message).to.include('  - Visualization Sales_By_Category (update failed)');
    });

    it('finishes the job when the same import is run again, updating what was saved instead of duplicating it', async () => {
      // First run: the visualization is created, the dashboard fails.
      client.createAsset.withArgs('Visualization').resolves({ id: '1AKnew' });
      client.createAsset.withArgs('Dashboard').onFirstCall().rejects(fail);
      await caught(importBundle(client, bundle([dashboard, viz]), options));

      // The saved visualization is now in the destination workspace, created there.
      client.findAsset.withArgs('Visualization', 'Sales_By_Category').resolves({ id: '1AKnew' });
      client.getWorkspaceAssets.resolves(new Map([['1AKnew', 'Created']]));
      client.updateAsset.withArgs('Visualization').resolves({ id: '1AKnew' });
      client.createAsset.withArgs('Dashboard').onSecondCall().resolves({ id: '0FKnew' });

      const results = await importBundle(client, bundle([dashboard, viz]), { ...options, overwrite: true });

      expect(results).to.deep.equal([
        { type: 'Visualization', name: 'Sales_By_Category', action: 'updated', id: '1AKnew' },
        { type: 'Dashboard', name: 'Superstore_Dashboard', action: 'created', id: '0FKnew' },
      ]);
      expect(client.createAsset.withArgs('Visualization').calledOnce).to.be.true;
      const body = client.createAsset.withArgs('Dashboard').secondCall.args[1] as any; // eslint-disable-line @typescript-eslint/no-explicit-any
      expect(body.widgets.visualization_1.source.id).to.equal('1AKnew');
    });
  });

  it('names the asset when a save fails for another reason', async () => {
    client.createAsset.rejects(new Error('Something broke.'));
    await expectError(
      importBundle(client, bundle([viz]), options),
      'ImportFailedError',
      /^Could not create Visualization "Sales_By_Category": Something broke\.$/
    );
  });

  it('keeps a non-Error save failure as the cause', async () => {
    // Deliberately not an Error: some failures from jsforce are plain objects.
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
    client.createAsset.callsFake(() => Promise.reject({ statusCode: 500 }));
    try {
      await importBundle(client, bundle([viz]), options);
      expect.fail('expected an error');
    } catch (e) {
      expect((e as Error & { cause?: Error }).cause?.message).to.equal('{"statusCode":500}');
    }
  });

  it('handles a null save failure', async () => {
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
    client.createAsset.callsFake(() => Promise.reject(null));
    await expectError(
      importBundle(client, bundle([viz]), options),
      'ImportFailedError',
      /^Could not create Visualization "Sales_By_Category": null\.$/
    );
  });

  it('fails when the workspace is missing', async () => {
    client.findWorkspace.resolves(undefined);
    await expectError(importBundle(client, bundle([viz]), options), 'WorkspaceNotFoundError');
  });

  it('says so when the workspace is not shared with the user', async () => {
    client.findWorkspace.rejects(
      Object.assign(new Error("You don't have access to view this workspace."), { errorCode: 'RECORD_ACCESS_DENIED' })
    );
    await expectError(importBundle(client, bundle([viz]), options), 'WorkspaceAccessDeniedError', /workspace "Tgt_WS"/);
  });

  it('rethrows a workspace lookup failure that is not an access problem', async () => {
    const boom = new Error('socket hang up');
    client.findWorkspace.rejects(boom);

    try {
      await importBundle(client, bundle([viz]), options);
      expect.fail('expected the lookup error');
    } catch (e) {
      expect(e).to.equal(boom);
      expect((e as Error).name).to.not.equal('WorkspaceAccessDeniedError');
    }
  });

  it('points filter, parameter and dynamic-token sources at the target semantic model and leaves other widgets alone', async () => {
    const widgetsDashboard: BundleAsset = {
      ...dashboard,
      dependencies: [{ type: 'SemanticModel', name: 'Superstore_Sales' }],
      definition: {
        name: 'Superstore_Dashboard',
        widgets: {
          filter_1: { type: 'filter', source: { id: '2SMsrc', name: 'Superstore_Sales' } },
          parameter_1: { type: 'Parameter', source: { id: '2SMsrc', name: 'Superstore_Sales' } },
          text_1: { type: 'text', source: { id: 'untouched', name: 'Superstore_Sales' } },
          viz_1: {
            type: 'visualization',
            dynamicTokens: {
              named: { source: { id: '2SMsrc', name: 'Superstore_Sales' } },
              nameless: { source: { id: 'keep' } },
              sourceless: {},
            },
          },
        },
      },
    };

    await importBundle(client, bundle([widgetsDashboard]), options);

    const widgets = (client.createAsset.firstCall.args[1] as any).widgets; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(widgets.filter_1.source).to.deep.equal({ id: '2SMtgt', name: 'Superstore_Sales' });
    expect(widgets.parameter_1.source).to.deep.equal({ id: '2SMtgt', name: 'Superstore_Sales' });
    expect(widgets.text_1.source.id).to.equal('untouched');
    expect(widgets.viz_1.dynamicTokens.named.source).to.deep.equal({ id: '2SMtgt', name: 'Superstore_Sales' });
    expect(widgets.viz_1.dynamicTokens.nameless.source).to.deep.equal({ id: 'keep' });
  });

  it('logs token references of a dashboard in the debug log', async () => {
    const lines: string[] = [];
    const tokenDashboard: BundleAsset = {
      ...dashboard,
      dependencies: [{ type: 'SemanticModel', name: 'Superstore_Sales' }],
      definition: {
        name: 'Superstore_Dashboard',
        widgets: {
          w: { type: 'visualization', dynamicTokens: { t: { source: { id: 'x', name: 'Superstore_Sales' } } } },
        },
      },
    };

    await importBundle(client, bundle([tokenDashboard]), { ...options, debug: (m) => lines.push(m) });

    expect(lines).to.include(
      'Dashboard Superstore_Dashboard references in the target org: workspace Tgt_WS, token w.t -> Superstore_Sales 2SMtgt'
    );
  });

  it('fails when the file is newer than the target org', async () => {
    await expectError(
      importBundle(client, bundle([viz], '68.07'), options),
      'TargetVersionTooLowError',
      /68\.07.*68\.00/
    );
  });

  it('refuses an --api-version below the version the file was read at, before any write', async () => {
    client.getAnalyticsVersion.resolves({ major: 69, patch: 0 });
    await expectError(
      importBundle(client, bundle([viz], '68.00'), { ...options, apiVersion: '67.0' }),
      'ApiVersionBelowFileError',
      /--api-version 67\.0 .*\(68\.00\)/
    );
    expect(client.createAsset.called).to.be.false;
  });

  it('accepts an --api-version at the release the file was read at', async () => {
    const results = await importBundle(client, bundle([viz], '68.00'), { ...options, apiVersion: '68.0' });

    expect(results[0].action).to.equal('created');
  });

  it('updates an existing asset with overwrite', async () => {
    client.findAsset.withArgs('Visualization', 'Sales_By_Category').resolves({ id: '1AKtgt' });

    const [result] = await importBundle(client, bundle([viz]), { ...options, overwrite: true });

    expect(result.action).to.equal('updated');
    expect(client.updateAsset.firstCall.args[1]).to.equal('Sales_By_Category');
  });

  it('fails before writing when a file asset was created in another workspace', async () => {
    client.findAsset.withArgs('Visualization', 'Sales_By_Category').resolves({ id: '1AKelsewhere' });
    client.findAsset.withArgs('Dashboard', 'Superstore_Dashboard').resolves({ id: '0FKelsewhere' });

    await expectError(
      importBundle(client, bundle([dashboard, viz]), options),
      'AssetInOtherWorkspaceError',
      /Visualization Sales_By_Category\n {2}- Dashboard Superstore_Dashboard/
    );
    expect(client.createAsset.called || client.updateAsset.called).to.be.false;
  });

  it('checks the workspace before anything exists, even with --overwrite', async () => {
    client.findAsset.withArgs('Visualization', 'Sales_By_Category').resolves({ id: '1AKelsewhere' });

    await expectError(
      importBundle(client, bundle([viz]), { ...options, overwrite: true }),
      'AssetInOtherWorkspaceError'
    );
    expect(client.updateAsset.called).to.be.false;
  });

  it('allows a dependency that lives in another workspace', async () => {
    client.findAsset.withArgs('Visualization', 'Sales_By_Category').resolves({ id: '1AKelsewhere' });

    const [result] = await importBundle(client, bundle([dashboard]), options);

    expect(result.action).to.equal('created');
  });

  describe('when assets already exist', () => {
    beforeEach(() => {
      client.findAsset.withArgs('Visualization', 'Sales_By_Category').resolves({ id: '1AKtgt' });
      client.findAsset.withArgs('Dashboard', 'Superstore_Dashboard').resolves({ id: '0FKtgt' });
    });

    it('fails without overwrite, listing every existing asset, and writes nothing', async () => {
      const err = await caught(importBundle(client, bundle([dashboard, viz]), options));

      expect(err.name).to.equal('AssetsExistError');
      expect(err.message).to.equal(
        [
          'These already exist in workspace "Tgt_WS" in the target org, so nothing was written:',
          '  - Visualization Sales_By_Category',
          '  - Dashboard Superstore_Dashboard',
        ].join('\n')
      );
      expect(err.actions).to.have.length(2);
      expect(err.actions?.[0]).to.include('--overwrite');
      expect(err.actions?.[1]).to.include('--with-dependencies');
      expect(client.createAsset.called || client.updateAsset.called).to.be.false;
    });

    it('lists only the existing assets, and creates nothing when some are new', async () => {
      client.findAsset.withArgs('Dashboard', 'Superstore_Dashboard').resolves(undefined);

      const err = await caught(importBundle(client, bundle([dashboard, viz]), options));

      expect(err.name).to.equal('AssetsExistError');
      expect(err.message).to.include('  - Visualization Sales_By_Category').and.not.include('Superstore_Dashboard');
      expect(client.createAsset.called || client.updateAsset.called).to.be.false;
    });

    it('fails the same way on a dry run without overwrite', async () => {
      const err = await caught(importBundle(client, bundle([dashboard, viz]), { ...options, dryRun: true }));

      expect(err.name).to.equal('AssetsExistError');
      expect(err.message).to.include('Visualization Sales_By_Category').and.include('Dashboard Superstore_Dashboard');
      expect(client.createAsset.called || client.updateAsset.called).to.be.false;
    });

    it('fails for an existing semantic model too', async () => {
      client.findSemanticModel.withArgs('Superstore_Sales').resolves({ id: '2SMtgt', workspaceId: '1Dytgt' });
      client.findSemanticModel.withArgs('Base_SDM').resolves({ id: '2SMbase' });

      const err = await caught(importBundle(client, bundle([model]), options));

      expect(err.name).to.equal('AssetsExistError');
      expect(err.message).to.include('  - SemanticModel Superstore_Sales');
      expect(client.updateSemanticModel.called || client.createSemanticModel.called).to.be.false;
    });

    it('reports would-update and would-create on a dry run with overwrite', async () => {
      client.findAsset.withArgs('Dashboard', 'Superstore_Dashboard').resolves(undefined);

      const results = await importBundle(client, bundle([dashboard, viz]), {
        ...options,
        dryRun: true,
        overwrite: true,
      });

      expect(results).to.deep.equal([
        { type: 'Visualization', name: 'Sales_By_Category', action: 'would-update' },
        { type: 'Dashboard', name: 'Superstore_Dashboard', action: 'would-create' },
      ]);
      expect(client.createAsset.called || client.updateAsset.called).to.be.false;
    });

    it('updates the existing assets and creates the new ones with overwrite', async () => {
      client.findAsset.withArgs('Dashboard', 'Superstore_Dashboard').resolves(undefined);
      client.updateAsset.withArgs('Visualization').resolves({ id: '1AKtgt' });
      client.createAsset.withArgs('Dashboard').resolves({ id: '0FKnew' });

      const results = await importBundle(client, bundle([dashboard, viz]), { ...options, overwrite: true });

      expect(results).to.deep.equal([
        { type: 'Visualization', name: 'Sales_By_Category', action: 'updated', id: '1AKtgt' },
        { type: 'Dashboard', name: 'Superstore_Dashboard', action: 'created', id: '0FKnew' },
      ]);
      expect(client.updateAsset.firstCall.args.slice(0, 2)).to.deep.equal(['Visualization', 'Sales_By_Category']);
      const body = client.createAsset.firstCall.args[1] as any; // eslint-disable-line @typescript-eslint/no-explicit-any
      expect(body.widgets.visualization_1.source.id).to.equal('1AKtgt');
    });
  });

  it('only reports on a dry run', async () => {
    options.dryRun = true;

    const results = await importBundle(client, bundle([viz]), options);

    expect(results).to.deep.equal([{ type: 'Visualization', name: 'Sales_By_Category', action: 'would-create' }]);
    expect(client.createAsset.called || client.updateAsset.called).to.be.false;
  });

  describe('source-org fields', () => {
    it('strips them from a visualization before saving', async () => {
      const exported: BundleAsset = {
        ...viz,
        definition: {
          ...viz.definition,
          id: '1AKsrc',
          lastModifiedDate: '2026-10-01T00:00:00.000Z',
          view: { id: 'view-src', label: 'Default' },
          workspace: { id: '1Dysrc', name: 'Src_WS', label: 'Source workspace' },
        },
      };

      await importBundle(client, bundle([exported]), options);

      const body = client.createAsset.firstCall.args[1] as any; // eslint-disable-line @typescript-eslint/no-explicit-any
      expect(body).to.not.have.any.keys('id', 'lastModifiedDate');
      expect(body.view).to.deep.equal({ label: 'Default' });
      expect(body.workspace).to.deep.equal({ id: '1Dytgt', name: 'Tgt_WS' });
      expect(exported.definition.id).to.equal('1AKsrc'); // input not mutated
    });

    it('strips them from a dashboard, its layouts, pages and widgets before saving', async () => {
      client.findAsset.withArgs('Visualization', 'Sales_By_Category').resolves({ id: '1AKtgt' });
      const exported: BundleAsset = {
        ...dashboard,
        definition: {
          ...dashboard.definition,
          id: '0FKsrc',
          lastModifiedDate: '2026-10-01T00:00:00.000Z',
          workspaceIdOrApiName: 'Src_WS',
          layouts: [
            {
              id: 'layout-src',
              name: 'default',
              pages: [{ id: 'page-src', widgets: [{ id: 'pw-src', name: 'visualization_1' }] }],
            },
          ],
          widgets: {
            visualization_1: {
              id: 'w-src',
              type: 'visualization',
              name: 'visualization_1',
              source: { id: '1AKsrc', name: 'Sales_By_Category' },
            },
          },
        },
      };

      await importBundle(client, bundle([exported]), options);

      const body = client.createAsset.firstCall.args[1] as any; // eslint-disable-line @typescript-eslint/no-explicit-any
      expect(body).to.not.have.any.keys('id', 'lastModifiedDate');
      expect(body.workspaceIdOrApiName).to.equal('Tgt_WS');
      expect(body.layouts).to.deep.equal([{ name: 'default', pages: [{ widgets: [{ name: 'visualization_1' }] }] }]);
      expect(body.widgets.visualization_1).to.deep.equal({
        type: 'visualization',
        name: 'visualization_1',
        source: { id: '1AKtgt', name: 'Sales_By_Category' },
      });
    });

    it('strips the source id and lastModifiedDate from a semantic model, and sets its workspace', async () => {
      client.findSemanticModel.resolves(undefined);
      const exported: BundleAsset = {
        ...baseModel,
        definition: { apiName: 'Base_SDM', id: '2SMsrc', lastModifiedDate: '2026-10-01T00:00:00.000Z' },
      };

      await importBundle(client, bundle([exported]), options);

      expect(client.createSemanticModel.firstCall.args[0]).to.deep.equal({
        apiName: 'Base_SDM',
        workspaceId: '1Dytgt',
      });
    });
  });

  describe("a semantic model's allowUnmapped", () => {
    const withUnmapped = (value?: boolean): BundleAsset => ({
      ...baseModel,
      definition: { apiName: 'Base_SDM', ...(value === undefined ? {} : { allowUnmapped: value }) },
    });

    for (const value of [false, true]) {
      it(`is sent as ${String(value)} when the file says ${String(value)}, on create and on update`, async () => {
        client.findSemanticModel.resolves(undefined);
        await importBundle(client, bundle([withUnmapped(value)]), options);
        expect(client.createSemanticModel.firstCall.args[0]).to.include({ apiName: 'Base_SDM', allowUnmapped: value });

        client.findSemanticModel.resolves({ id: '2SMtgt', workspaceId: '1Dytgt' });
        await importBundle(client, bundle([withUnmapped(value)]), { ...options, overwrite: true });
        expect(client.updateSemanticModel.firstCall.args[1]).to.include({ apiName: 'Base_SDM', allowUnmapped: value });
      });
    }

    it('is left out when the file does not carry it, so the client uses its default (true)', async () => {
      client.findSemanticModel.resolves(undefined);

      await importBundle(client, bundle([withUnmapped()]), options);

      expect(client.createSemanticModel.firstCall.args[0]).to.not.have.property('allowUnmapped');
    });
  });

  it('imports a file that does not name its source org', async () => {
    const { source, ...rest } = bundle([viz]);
    expect(source).to.not.equal(undefined);
    const lines: string[] = [];

    const results = await importBundle(client, rest, { ...options, debug: (m) => lines.push(m) });

    expect(results).to.deep.equal([{ type: 'Visualization', name: 'Sales_By_Category', action: 'created', id: 'NEW' }]);
    expect(lines).to.include('File has 1 asset(s), exported at 68.00');
  });

  it('creates semantic models first, base models first, and points the viz at the new model', async () => {
    client.findSemanticModel.resolves(undefined);
    client.createSemanticModel.onFirstCall().resolves({ id: '2SMbasenew' });

    const results = await importBundle(client, bundle([viz, model, baseModel]), options);

    expect(results.map((r) => [r.type, r.name, r.action])).to.deep.equal([
      ['SemanticModel', 'Base_SDM', 'created'],
      ['SemanticModel', 'Superstore_Sales', 'created'],
      ['Visualization', 'Sales_By_Category', 'created'],
    ]);
    expect(client.createSemanticModel.secondCall.args[0]).to.include({
      apiName: 'Superstore_Sales',
      workspaceId: '1Dytgt',
    });
    expect((client.createAsset.firstCall.args[1].dataSource as { id: string }).id).to.equal('2SMnew');
  });

  it('replaces an existing semantic model in the destination workspace', async () => {
    client.findSemanticModel.withArgs('Superstore_Sales').resolves({ id: '2SMtgt', workspaceId: '1Dytgt' });
    client.findSemanticModel.withArgs('Base_SDM').resolves({ id: '2SMbase' });

    const [result] = await importBundle(client, bundle([model]), { ...options, overwrite: true });

    expect(result).to.include({ action: 'updated', id: '2SMupd' });
    expect(client.updateSemanticModel.firstCall.args[0]).to.equal('Superstore_Sales');
  });

  it('refuses a semantic model that belongs to another workspace', async () => {
    client.findSemanticModel.withArgs('Superstore_Sales').resolves({ id: '2SMtgt', workspaceId: '1Dyother' });
    await expectError(
      importBundle(client, bundle([model, baseModel]), options),
      'AssetInOtherWorkspaceError',
      /SemanticModel Superstore_Sales/
    );
  });

  it('explains a missing semantic model permission', async () => {
    client.findSemanticModel.resolves(undefined);
    client.createSemanticModel.rejects(new Error('User lacks the required Create permissions'));
    try {
      await importBundle(client, bundle([baseModel]), options);
      expect.fail('expected AccessDeniedError');
    } catch (e) {
      expect((e as Error).name).to.equal('AccessDeniedError');
      expect((e as SfError).actions?.[0]).to.match(/Semantic Models object/);
    }
  });

  it('fails before writing when a Data 360 table is missing', async () => {
    const tables = [
      { dataObjectName: 'orders__dll', dataObjectType: 'Dlo' },
      { dataObjectName: 'Acct__dlm', dataObjectType: 'Dmo' },
    ];
    client.findSemanticModel.resolves(undefined);
    client.findDataObject.withArgs('Dlo', 'orders__dll').resolves({ dataLakeObjects: [] });

    const err = await importBundle(client, bundle([withTables(tables)]), options).catch((e: SfError) => e);

    expect(err).to.be.instanceOf(SfError);
    expect((err as SfError).name).to.equal('MissingDataObjectsError');
    expect((err as SfError).message)
      .to.include('DMO Acct__dlm')
      .and.not.include('orders__dll');
    expect(client.createSemanticModel.called).to.equal(false);
  });

  it('only warns about a Data 360 table it cannot read', async () => {
    client.findSemanticModel.resolves(undefined);
    client.findDataObject.rejects(Object.assign(new Error('Internal Error'), { errorCode: 'INTERNAL_ERROR' }));
    const log = sinon.stub();

    await importBundle(client, bundle([withTables([{ dataObjectName: 'orders__dll', dataObjectType: 'Dlo' }])]), {
      ...options,
      log,
    });

    expect(log.firstCall.args[0]).to.match(/couldn't check[\s\S]*DLO orders__dll/);
    expect(client.createSemanticModel.calledOnce).to.equal(true);
  });

  it('fails before writing when the dataspace is missing or has another prefix', async () => {
    const inDataspace = (name: string, dataspace: string): BundleAsset => ({
      ...baseModel,
      name,
      definition: { apiName: name, dataspace },
    });
    client.findSemanticModel.resolves(undefined);
    client.findDataSpace.withArgs('ndd1').resolves({ name: 'ndd1', prefix: 'nd2' });

    const err = await importBundle(
      client,
      bundle([inDataspace('nd1_Sales', 'ndd1'), inDataspace('x_Other', 'gone')]),
      options
    ).catch((e: SfError) => e);

    expect((err as SfError).name).to.equal('DataspaceMismatchError');
    expect((err as SfError).message)
      .to.include('prefix "nd2"')
      .and.include("gone doesn't exist");
    expect(client.createSemanticModel.called).to.equal(false);
  });

  it('accepts a dataspace with the same prefix', async () => {
    client.findSemanticModel.resolves(undefined);
    client.findDataSpace.resolves({ name: 'ndd1', prefix: 'nd1' });

    await importBundle(
      client,
      bundle([{ ...baseModel, name: 'nd1_Sales', definition: { apiName: 'nd1_Sales', dataspace: 'ndd1' } }]),
      options
    );

    expect(client.createSemanticModel.firstCall.args[0]).to.include({ apiName: 'nd1_Sales', dataspace: 'ndd1' });
  });

  it('stops when a Data 360 table lookup fails for another reason', async () => {
    client.findSemanticModel.resolves(undefined);
    client.findDataObject.rejects(Object.assign(new Error('socket hang up'), { errorCode: 'ECONNRESET' }));

    const err = await importBundle(
      client,
      bundle([withTables([{ dataObjectName: 'orders__dll', dataObjectType: 'Dlo' }])]),
      options
    ).catch((e: SfError) => e);

    expect((err as SfError).name).to.equal('DataObjectLookupFailedError');
    expect((err as SfError).cause).to.have.property('message', 'socket hang up');
    expect(client.createSemanticModel.called).to.equal(false);
  });

  it('writes ids, plan and outcomes to the debug log', async () => {
    const lines: string[] = [];
    client.createAsset.withArgs('Visualization').resolves({ id: '1AKnew' });
    client.createAsset.withArgs('Dashboard').rejects(Object.assign(new Error('Bad'), { errorCode: 'INVALID_INPUT' }));

    await expectError(
      importBundle(client, bundle([dashboard, viz]), { ...options, debug: (m) => lines.push(m) }),
      'ImportFailedError',
      /Bad/
    );

    expect(lines).to.include.members([
      'File version 68.00, target org version 68.00',
      'Workspace Tgt_WS: found (1Dytgt)',
      'Dependency SemanticModel Superstore_Sales: found in the target (2SMtgt)',
      'Visualization Sales_By_Category: not in the target yet',
      'Checks passed. Plan: create Visualization Sales_By_Category, create Dashboard Superstore_Dashboard',
      'Visualization Sales_By_Category references in the target org: workspace 1Dytgt, dataSource Superstore_Sales 2SMtgt',
      'Created Visualization Sales_By_Category: id 1AKnew',
      'Dashboard Superstore_Dashboard references in the target org: workspace Tgt_WS, widget visualization_1 -> Sales_By_Category 1AKnew',
      'Saving Dashboard Superstore_Dashboard failed: INVALID_INPUT: Bad',
    ]);
  });

  it('recognizes the semantic layer not-found error', () => {
    const e = Object.assign(new Error('Semantic object not found'), {
      errorCode: 'Error',
      data: { output: { errorName: 'SEMANTIC_ENTITY_NOT_EXIST', errorCategory: 'ENTITY_NOT_FOUND' } },
    });
    expect(isNotFound(e)).to.be.true;
  });

  it('handles rejections that are not objects', () => {
    expect(isNotFound(null)).to.be.false;
    expect(isNotFound('not found')).to.be.false;
  });
});

async function caught(promise: Promise<unknown>): Promise<SfError> {
  try {
    await promise;
  } catch (e) {
    expect(e).to.be.instanceOf(SfError);
    return e as SfError;
  }
  return expect.fail('expected an error');
}

async function expectError(promise: Promise<unknown>, name: string, message?: RegExp): Promise<void> {
  try {
    await promise;
  } catch (e) {
    expect((e as Error).name).to.equal(name);
    if (message) expect((e as Error).message).to.match(message);
    return;
  }
  expect.fail(`expected ${name}`);
}

describe('importBundle: assets the workspace only references', () => {
  let client: sinon.SinonStubbedInstance<TableauClient>;
  let options: ImportOptions;
  let log: string[];

  const withReferences = (
    assets: BundleAsset[],
    referenced: Array<{ type: BundleAsset['type']; name: string }>
  ): Bundle => ({
    ...bundle(assets),
    workspace: { name: 'Src_WS', label: 'Source', referenced },
  });
  const blank = { type: 'Dashboard', name: 'Blank_Dashboard' } as const;
  const shared = { type: 'Visualization', name: 'Shared_Viz' } as const;

  beforeEach(() => {
    log = [];
    client = sinon.createStubInstance(TableauClient);
    client.getAnalyticsVersion.resolves({ major: 68, patch: 0 });
    client.findWorkspace.resolves({ id: '1Dytgt', name: 'Tgt_WS' });
    client.getWorkspaceAssets.resolves(new Map());
    client.addReferencedAsset.resolves(true);
    client.findSemanticModel.resolves({ id: '2SMtgt', name: 'Superstore_Sales' });
    client.findAsset.resolves(undefined);
    client.findAsset.withArgs('Dashboard', 'Blank_Dashboard').resolves({ id: '0FKblank' });
    client.findAsset.withArgs('Visualization', 'Shared_Viz').resolves({ id: '1AKshared' });
    client.createAsset.resolves({ id: 'NEW' });
    options = { destinationWorkspace: 'Tgt_WS', dryRun: false, overwrite: false, log: (m) => log.push(m) };
  });

  it('adds each as Referenced after the assets are saved, and reports it', async () => {
    const results = await importBundle(client, withReferences([dashboard, viz], [blank, shared]), options);

    expect(results).to.deep.equal([
      { type: 'Visualization', name: 'Sales_By_Category', action: 'created', id: 'NEW' },
      { type: 'Dashboard', name: 'Superstore_Dashboard', action: 'created', id: 'NEW' },
      { type: 'Dashboard', name: 'Blank_Dashboard', action: 'referenced', id: '0FKblank' },
      { type: 'Visualization', name: 'Shared_Viz', action: 'referenced', id: '1AKshared' },
    ]);
    expect(client.addReferencedAsset.args).to.deep.equal([
      ['1Dytgt', 'Dashboard', '0FKblank'],
      ['1Dytgt', 'Visualization', '1AKshared'],
    ]);
    expect(client.addReferencedAsset.firstCall.calledAfter(client.createAsset.lastCall)).to.be.true;
  });

  it('does nothing for a file without references', async () => {
    await importBundle(client, bundle([viz]), options);

    expect(client.addReferencedAsset.called).to.be.false;
  });

  it('fails before writing, listing every one that is missing from the target org', async () => {
    client.findAsset.withArgs('Dashboard', 'Blank_Dashboard').resolves(undefined);
    client.findAsset.withArgs('Visualization', 'Shared_Viz').resolves(undefined);

    await expectError(
      importBundle(client, withReferences([viz], [blank, shared]), options),
      'MissingReferencedAssetsError',
      /\n {2}- Dashboard Blank_Dashboard\n {2}- Visualization Shared_Viz\n/
    );
    expect(client.createAsset.called).to.be.false;
    expect(client.addReferencedAsset.called).to.be.false;
  });

  it('fails the same way on a dry run, and writes nothing', async () => {
    client.findAsset.withArgs('Dashboard', 'Blank_Dashboard').resolves(undefined);
    options.dryRun = true;

    await expectError(importBundle(client, withReferences([viz], [blank]), options), 'MissingReferencedAssetsError');
    expect(client.createAsset.called || client.updateAsset.called || client.addReferencedAsset.called).to.be.false;
  });

  it('reports would-reference on a dry run, and already-referenced for one the workspace has', async () => {
    client.getWorkspaceAssets.resolves(new Map([['1AKshared', 'Referenced']]));
    options.dryRun = true;

    const results = await importBundle(client, withReferences([viz], [blank, shared]), options);

    expect(results.slice(1)).to.deep.equal([
      { type: 'Dashboard', name: 'Blank_Dashboard', action: 'would-reference' },
      { type: 'Visualization', name: 'Shared_Viz', action: 'already-referenced' },
    ]);
    expect(client.createAsset.called || client.addReferencedAsset.called).to.be.false;
  });

  it('leaves one the workspace already has, as Referenced or Created, and posts nothing when run again', async () => {
    client.getWorkspaceAssets.resolves(
      new Map([
        ['0FKblank', 'Referenced'],
        ['1AKshared', 'Created'],
      ])
    );

    const results = await importBundle(client, withReferences([viz], [blank, shared]), options);

    expect(results.slice(1).map((r) => r.action)).to.deep.equal(['already-referenced', 'already-referenced']);
    expect(client.addReferencedAsset.called).to.be.false;
  });

  it('takes a 304 (no body) from the API as already referenced', async () => {
    client.addReferencedAsset.onFirstCall().resolves(false);

    const results = await importBundle(client, withReferences([viz], [blank, shared]), options);

    expect(results.slice(1).map((r) => r.action)).to.deep.equal(['already-referenced', 'referenced']);
  });

  it('takes a DUPLICATE_VALUE error from the API as already referenced', async () => {
    client.addReferencedAsset
      .onFirstCall()
      .rejects(Object.assign(new Error('DUPLICATE_VALUE'), { errorCode: 'DUPLICATE_VALUE' }));

    const results = await importBundle(client, withReferences([viz], [blank, shared]), options);

    expect(results.slice(1).map((r) => r.action)).to.deep.equal(['already-referenced', 'referenced']);
  });

  it('counts a reference the user cannot see as missing, and lists it with the others', async () => {
    client.findAsset
      .withArgs('Dashboard', 'Blank_Dashboard')
      .rejects(Object.assign(new Error('no access'), { errorCode: 'INSUFFICIENT_ACCESS' }));
    client.findSemanticModel.withArgs('Hidden_SDM').resolves(undefined);

    await expectError(
      importBundle(client, withReferences([viz], [blank, { type: 'SemanticModel', name: 'Hidden_SDM' }]), options),
      'MissingReferencedAssetsError',
      /Dashboard Blank_Dashboard[\s\S]*SemanticModel Hidden_SDM/
    );
  });

  it('names both a missing dependency and a missing reference in one error', async () => {
    client.findAsset.withArgs('Visualization', 'Sales_By_Category').resolves(undefined);
    client.findAsset.withArgs('Dashboard', 'Blank_Dashboard').resolves(undefined);

    const err = await caught(importBundle(client, withReferences([dashboard], [blank]), options));

    expect(err.message).to.match(/Visualization Sales_By_Category/);
    expect(err.message).to.match(/Dashboard Blank_Dashboard/);
  });

  it('leaves a reference that is also a dependency to the dependency check, which lists it once', async () => {
    client.findAsset.withArgs('Visualization', 'Sales_By_Category').resolves(undefined);
    client.findAsset.withArgs('Dashboard', 'Blank_Dashboard').resolves(undefined);

    // The dashboard needs the visualization, which isn't in the file: the dependency check names it.
    await expectError(
      importBundle(
        client,
        withReferences([dashboard], [{ type: 'Visualization', name: 'Sales_By_Category' }, blank]),
        options
      ),
      'MissingDependenciesError',
      /Visualization Sales_By_Category/
    );
    expect(client.findAsset.withArgs('Visualization', 'Sales_By_Category').callCount).to.equal(1);
  });

  it('uses the id the dependency check found when the reference is also a dependency', async () => {
    client.findAsset.withArgs('Visualization', 'Sales_By_Category').resolves({ id: '1AKdep' });
    client.findAsset.withArgs('Dashboard', 'Superstore_Dashboard').resolves(undefined);

    await importBundle(
      client,
      withReferences([dashboard], [{ type: 'Visualization', name: 'sales_by_category' }]),
      options
    );

    expect(client.addReferencedAsset.args).to.deep.equal([['1Dytgt', 'Visualization', '1AKdep']]);
  });

  it('stops at the first reference that fails, naming it and the ones not added, with exit code 68', async () => {
    client.addReferencedAsset.onFirstCall().resolves(true);
    client.addReferencedAsset.onSecondCall().rejects(new Error('boom.'));
    const third = { type: 'SemanticModel', name: 'Third_SDM' } as const;
    client.findSemanticModel.withArgs('Third_SDM').resolves({ id: '2SMthird' });

    const err = await caught(importBundle(client, withReferences([viz], [blank, shared, third]), options));

    expect(err.name).to.equal('ImportFailedError');
    expect(err.exitCode).to.equal(68);
    expect(err.message).to.match(/^Could not add Visualization "Shared_Viz" to the workspace as Referenced: boom\./);
    expect(err.message).to.include('  - Visualization Sales_By_Category (created');
    expect(err.message).to.include('  - Dashboard Blank_Dashboard (referenced, 0FKblank)');
    expect(err.message).to.include('  - Visualization Shared_Viz (reference failed)');
    expect(err.message).to.include('  - SemanticModel Third_SDM (reference not attempted)');
    expect(err.data).to.have.property('notSaved');
  });
});

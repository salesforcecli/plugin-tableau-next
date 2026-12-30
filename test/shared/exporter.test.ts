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
import { readFileSync } from 'node:fs';
import { expect } from 'chai';
import sinon from 'sinon';
import { SfError } from '@salesforce/core';
import { AssetType, externalDependencies } from '../../src/shared/bundle.js';
import { exportAssets, ExportOptions } from '../../src/shared/exporter.js';
import { ExportApiError, ExportAssetType } from '../../src/shared/metadataExport.js';
import { TableauClient } from '../../src/shared/tableauClient.js';
import { buildServerZip, ZipAssetSpec, ZipOptions } from './zipFixture.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
const fixture = (name: string): any =>
  JSON.parse(readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8'));

describe('exportAssets', () => {
  let client: sinon.SinonStubbedInstance<TableauClient>;
  const at68 = { major: 68, patch: 0 };

  /** The source org answers the call with a zip of these assets, at the requested version by default. */
  const serve = (assets: ZipAssetSpec[], options: ZipOptions = {}): void => {
    client.exportMetadata.callsFake(async (request) =>
      buildServerZip(assets, { exportVersion: request.targetVersion, ...options })
    );
  };
  /** Exports one asset, as most of these tests do; `root` is the one requested asset. */
  const exportOne = async (
    c: TableauClient,
    type: ExportAssetType,
    apiName: string,
    targetVersion: { major: number; patch: number },
    options: ExportOptions = {}
  ) => {
    const result = await exportAssets(c, [{ type, apiName }], targetVersion, options);
    return { ...result, root: result.requested.at(0) };
  };
  const names = (assets: Array<{ type: AssetType; name: string }>): string[] =>
    assets.map((a) => `${a.type} ${a.name}`);

  /** Runs the export and returns the error it fails with. */
  const failure = async (type: ExportAssetType, apiName: string, options: ExportOptions = {}): Promise<SfError> => {
    try {
      await exportOne(client, type, apiName, at68, options);
    } catch (e) {
      return e as SfError;
    }
    expect.fail('expected the export to fail');
  };

  beforeEach(() => {
    client = sinon.createStubInstance(TableauClient);
    Object.defineProperty(client, 'orgId', { value: '00Dsrc' });
    Object.defineProperty(client, 'instanceUrl', { value: 'https://src' });
    Object.defineProperty(client, 'username', { value: 'me@src.org' });
    client.getAnalyticsVersion.resolves({ major: 68, patch: 7 });
  });

  it('exports only the requested asset by default, in one call, and records what it needs', async () => {
    serve([
      {
        type: 'Dashboard',
        apiName: 'Dash',
        deps: [
          ['Visualization', 'V1'],
          ['SemanticModel', 'Filter_SDM'],
        ],
      },
    ]);

    const { bundle, root } = await exportOne(client, 'Dashboard', 'Dash', at68);

    expect(client.exportMetadata.callCount).to.equal(1);
    expect(client.exportMetadata.firstCall.args[0]).to.deep.equal({
      targetVersion: '68.00',
      includeDependencies: false,
      assets: [{ apiName: 'Dash', type: 'Dashboard' }],
    });
    expect(names(bundle.assets)).to.deep.equal(['Dashboard Dash']);
    expect(root).to.equal(bundle.assets[0]);
    expect(externalDependencies(bundle.assets)).to.deep.equal([
      { type: 'Visualization', name: 'V1' },
      { type: 'SemanticModel', name: 'Filter_SDM' },
    ]);
  });

  it('returns the zip bytes exactly as the server sent them', async () => {
    const zip = await buildServerZip([{ type: 'Visualization', apiName: 'V1' }], { exportVersion: '68.00' });
    client.exportMetadata.resolves(zip);

    const result = await exportOne(client, 'Visualization', 'V1', at68);

    expect(result.zip).to.equal(zip);
  });

  it('names the file after the manifest exportedDate', async () => {
    serve([{ type: 'Visualization', apiName: 'V1' }], { exportedDate: '2026-10-08T22:15:03.123Z' });

    const { fileName, bundle } = await exportOne(client, 'Visualization', 'V1', at68);

    expect(fileName).to.equal('export_20261008T221503Z.zip');
    expect(bundle.exportedAt).to.equal('2026-10-08T22:15:03.123Z');
  });

  it('reads at the lower version and calls the REST version of the source org', async () => {
    serve([{ type: 'Visualization', apiName: 'V1' }]);

    const { bundle } = await exportOne(client, 'Visualization', 'V1', at68);

    const [request, apiVersion] = client.exportMetadata.firstCall.args;
    expect(request.targetVersion).to.equal('68.00');
    expect(apiVersion).to.deep.equal({ major: 68, patch: 7 });
    expect(bundle.exportedAtVersion).to.equal('68.00');
    expect(bundle).to.not.have.property('source');
  });

  it('caps the read and the REST version of the call at --api-version', async () => {
    client.getAnalyticsVersion.resolves({ major: 69, patch: 3 });
    serve([{ type: 'Visualization', apiName: 'V1' }]);

    const { bundle } = await exportOne(client, 'Visualization', 'V1', { major: 69, patch: 2 }, { apiVersion: '68.0' });

    const [request, apiVersion] = client.exportMetadata.firstCall.args;
    expect(request.targetVersion).to.equal('68.00');
    expect(apiVersion).to.deep.equal({ major: 68, patch: 0 });
    expect(bundle.exportedAtVersion).to.equal('68.00');
  });

  it('keeps the negotiated patch when --api-version is the same release', async () => {
    serve([{ type: 'Visualization', apiName: 'V1' }]);

    const { bundle } = await exportOne(client, 'Visualization', 'V1', { major: 68, patch: 5 }, { apiVersion: '68.0' });

    expect(bundle.exportedAtVersion).to.equal('68.05');
    expect(client.exportMetadata.firstCall.args[1]).to.deep.equal({ major: 68, patch: 7 });
  });

  it('refuses an --api-version older than the export API, before any call', async () => {
    const e = await failure('Visualization', 'V1', { apiVersion: '67.0' });

    expect(e.name).to.equal('ApiVersionTooLowError');
    expect(e.message).to.equal(
      '--api-version 67.0 is too low for export: the metadata export API needs API version 68.0 (release 264) or later.'
    );
    expect(e.actions?.[0]).to.include('--api-version 68.0 or later');
    expect(client.getAnalyticsVersion.called).to.be.false;
    expect(client.exportMetadata.called).to.be.false;
  });

  it('refuses a source org older than 264', async () => {
    client.getAnalyticsVersion.resolves({ major: 66, patch: 4 });

    const e = await failure('Dashboard', 'Dash');

    expect(e.name).to.equal('ExportApiUnavailableError');
    expect(e.message).to.equal(
      'Source org me@src.org is on release 260 (API version 66.0); export needs the metadata export API, which comes with release 264 (API version 68.0) or later.'
    );
    expect(e.actions).to.deep.equal([
      'Export from an org on release 264 or later. Run "sf org display --target-org me@src.org" to see the org\'s API version.',
    ]);
    expect(client.exportMetadata.called).to.be.false;
  });

  it('rejects a record id before calling the org', async () => {
    const e = await failure('Dashboard', '0FKxx0000004C92CAE');

    expect(e.name).to.equal('InvalidApiNameError');
    expect(e.message).to.include('looks like a record id');
    expect(client.getAnalyticsVersion.called).to.be.false;
  });

  it('does not send includeShares by default', async () => {
    serve([{ type: 'Visualization', apiName: 'V1' }]);

    await exportOne(client, 'Visualization', 'V1', at68);

    expect(client.exportMetadata.firstCall.args[0]).to.not.have.property('includeShares');
  });

  it('with --include-shares sends includeShares=true in the request body', async () => {
    serve([{ type: 'Visualization', apiName: 'V1' }]);

    await exportOne(client, 'Visualization', 'V1', at68, { includeShares: true });

    expect(client.exportMetadata.firstCall.args[0].includeShares).to.equal(true);
  });

  it('with --with-dependencies asks the server for them in the same call and writes import order', async () => {
    serve([
      {
        type: 'Dashboard',
        apiName: 'Dash',
        deps: [
          ['Visualization', 'V1'],
          ['Visualization', 'V2'],
          ['SemanticModel', 'S1'],
        ],
      },
      { type: 'Visualization', apiName: 'V2', deps: [['SemanticModel', 'S1']] },
      { type: 'SemanticModel', apiName: 'S1' },
      { type: 'Visualization', apiName: 'V1', deps: [['SemanticModel', 'S1']] },
    ]);

    const { bundle, root } = await exportOne(client, 'Dashboard', 'Dash', at68, { withDependencies: true });

    expect(client.exportMetadata.callCount).to.equal(1);
    expect(client.exportMetadata.firstCall.args[0]).to.deep.equal({
      targetVersion: '68.00',
      includeDependencies: true,
      assets: [{ apiName: 'Dash', type: 'Dashboard' }],
    });
    expect(names(bundle.assets)).to.deep.equal([
      'SemanticModel S1',
      'Visualization V2',
      'Visualization V1',
      'Dashboard Dash',
    ]);
    expect(root?.name).to.equal('Dash');
    expect(externalDependencies(bundle.assets)).to.deep.equal([]);
  });

  it('puts base semantic models before the models that extend them', async () => {
    serve([
      { type: 'SemanticModel', apiName: 'Ext', deps: [['SemanticModel', 'Base']] },
      { type: 'SemanticModel', apiName: 'Base', deps: [['SemanticModel', 'Base2']] },
      { type: 'SemanticModel', apiName: 'Base2' },
    ]);

    const { bundle } = await exportOne(client, 'SemanticModel', 'Ext', at68, { withDependencies: true });

    expect(names(bundle.assets)).to.deep.equal(['SemanticModel Base2', 'SemanticModel Base', 'SemanticModel Ext']);
  });

  it('finds the requested asset whatever case the server names it in', async () => {
    serve([
      { type: 'Visualization', apiName: 'v1' },
      { type: 'Dashboard', apiName: 'DASH', requested: true, deps: [['Visualization', 'v1']] },
    ]);

    const { bundle, root } = await exportOne(client, 'Dashboard', 'Dash', at68, { withDependencies: true });

    expect(root).to.include({ type: 'Dashboard', name: 'DASH' });
    expect(root).to.equal(bundle.assets[1]);
  });

  it('keeps the payload as the server wrote it, and takes label and workspace from the zip', async () => {
    const body = fixture('export-dashboard.json');
    serve([
      {
        type: 'Dashboard',
        apiName: body.name,
        label: body.label,
        deps: [
          ['Visualization', 'OpportunityProduct_viz'],
          ['Workspace', 'PO_Workspace'],
        ],
        payload: body,
      },
    ]);

    const [asset] = (await exportOne(client, 'Dashboard', body.name, at68)).bundle.assets;

    expect(asset).to.include({ label: 'Opportunity Product Dashboard', sourceWorkspace: 'PO_Workspace' });
    expect(asset.definition).to.deep.equal(body);
    // Only the dependency types import links.
    expect(asset.dependencies).to.deep.equal([{ type: 'Visualization', name: 'OpportunityProduct_viz' }]);
  });

  it('keeps non-ASCII labels intact', async () => {
    const label = 'Ventes € — 売上 ☕';
    serve([{ type: 'Visualization', apiName: 'V1', label, payload: { name: 'V1', label } }]);

    const { bundle } = await exportOne(client, 'Visualization', 'V1', at68);

    expect(bundle.assets[0].label).to.equal(label);
    expect(bundle.assets[0].definition.label).to.equal(label);
  });

  describe('several assets', () => {
    const many = async (targets: Array<[ExportAssetType, string]>, options: ExportOptions = {}) =>
      exportAssets(
        client,
        targets.map(([type, apiName]) => ({ type, apiName })),
        at68,
        options
      );

    it('sends them all in one call and returns one zip, with the requested ones in the order given', async () => {
      serve([
        { type: 'Dashboard', apiName: 'Dash_B', deps: [['Visualization', 'V1']] },
        { type: 'Dashboard', apiName: 'Dash_A', requested: true },
        { type: 'Visualization', apiName: 'V1', requested: true },
        { type: 'SemanticModel', apiName: 'S1', requested: false },
      ]);

      const { bundle, requested, zip } = await many(
        [
          ['Dashboard', 'Dash_A'],
          ['Dashboard', 'Dash_B'],
          ['Visualization', 'V1'],
        ],
        { withDependencies: true }
      );

      expect(client.exportMetadata.callCount).to.equal(1);
      expect(client.exportMetadata.firstCall.args[0]).to.deep.equal({
        targetVersion: '68.00',
        includeDependencies: true,
        assets: [
          { apiName: 'Dash_A', type: 'Dashboard' },
          { apiName: 'Dash_B', type: 'Dashboard' },
          { apiName: 'V1', type: 'Visualization' },
        ],
      });
      expect(zip.equals(await client.exportMetadata.firstCall.returnValue)).to.be.true;
      expect(names(requested)).to.deep.equal(['Dashboard Dash_A', 'Dashboard Dash_B', 'Visualization V1']);
      expect(names(bundle.assets)).to.deep.equal([
        'SemanticModel S1',
        'Visualization V1',
        'Dashboard Dash_B',
        'Dashboard Dash_A',
      ]);
    });

    it('sends a repeated asset once, whatever its case', async () => {
      serve([{ type: 'Visualization', apiName: 'V1' }]);

      const { requested } = await many([
        ['Visualization', 'V1'],
        ['Visualization', 'v1'],
      ]);

      expect(client.exportMetadata.firstCall.args[0].assets).to.deep.equal([{ apiName: 'V1', type: 'Visualization' }]);
      expect(names(requested)).to.deep.equal(['Visualization V1']);
    });

    it('fails if the zip is missing any of them', async () => {
      serve([{ type: 'Dashboard', apiName: 'Dash_A' }]);

      try {
        await many([
          ['Dashboard', 'Dash_A'],
          ['Dashboard', 'Dash_B'],
        ]);
        expect.fail('expected the export to fail');
      } catch (e) {
        expect((e as SfError).name).to.equal('UnexpectedResponseError');
        expect((e as SfError).message).to.include('Dash_B');
      }
    });

    it('refuses a workspace with other assets, before any call', async () => {
      try {
        await many([
          ['Workspace', 'WS'],
          ['Dashboard', 'Dash'],
        ]);
        expect.fail('expected the export to fail');
      } catch (e) {
        expect((e as SfError).name).to.equal('WorkspaceWithOtherAssetsError');
      }
      expect(client.exportMetadata.called).to.be.false;
      expect(client.getAnalyticsVersion.called).to.be.false;
    });

    it('refuses more than 200 requested assets, before any call', async () => {
      const targets = Array.from({ length: 201 }, (_, i): [ExportAssetType, string] => ['Visualization', `V${i}`]);
      try {
        await many(targets);
        expect.fail('expected the export to fail');
      } catch (e) {
        expect((e as SfError).name).to.equal('TooManyRequestedError');
        expect((e as SfError).message).to.equal('201 assets were requested, but one export can hold at most 200.');
      }
      expect(client.exportMetadata.called).to.be.false;
    });

    it('checks every API name before any call', async () => {
      try {
        await many([
          ['Visualization', 'V1'],
          ['Dashboard', '0FKxx0000004C92CAE'],
        ]);
        expect.fail('expected the export to fail');
      } catch (e) {
        expect((e as SfError).name).to.equal('InvalidApiNameError');
      }
      expect(client.exportMetadata.called).to.be.false;
    });
  });

  describe('a workspace', () => {
    it('always asks for its dependencies, and holds the assets but not the workspace', async () => {
      serve([
        {
          type: 'Workspace',
          apiName: 'WS',
          label: 'Sales',
          deps: [
            ['Dashboard', 'Dash', 'Created'],
            ['Visualization', 'V1', 'Created'],
            ['SemanticModel', 'S1', 'Created'],
            ['Visualization', 'Shared_Viz', 'Referenced'],
          ],
        },
        {
          type: 'Dashboard',
          apiName: 'Dash',
          deps: [
            ['Visualization', 'V1'],
            ['Visualization', 'Shared_Viz'],
          ],
        },
        { type: 'Visualization', apiName: 'V1', deps: [['SemanticModel', 'S1']] },
        { type: 'SemanticModel', apiName: 'S1' },
      ]);

      const { bundle, root } = await exportOne(client, 'Workspace', 'WS', at68);

      expect(client.exportMetadata.callCount).to.equal(1);
      expect(client.exportMetadata.firstCall.args[0]).to.deep.equal({
        targetVersion: '68.00',
        includeDependencies: true,
        assets: [{ apiName: 'WS', type: 'Workspace' }],
      });
      expect(names(bundle.assets)).to.deep.equal(['SemanticModel S1', 'Visualization V1', 'Dashboard Dash']);
      expect(bundle.workspace).to.deep.equal({
        name: 'WS',
        label: 'Sales',
        referenced: [{ type: 'Visualization', name: 'Shared_Viz' }],
      });
      expect(root).to.equal(undefined);
      expect(externalDependencies(bundle.assets)).to.deep.equal([{ type: 'Visualization', name: 'Shared_Viz' }]);
    });

    it('asks for dependencies with --with-dependencies too', async () => {
      serve([
        { type: 'Workspace', apiName: 'WS', deps: [['Dashboard', 'Dash', 'Created']] },
        { type: 'Dashboard', apiName: 'Dash' },
      ]);

      await exportOne(client, 'Workspace', 'WS', at68, { withDependencies: true });

      expect(client.exportMetadata.firstCall.args[0].includeDependencies).to.equal(true);
    });

    it('fails when it created nothing', async () => {
      serve([{ type: 'Workspace', apiName: 'WS', deps: [['Dashboard', 'Dash', 'Referenced']] }]);

      const e = await failure('Workspace', 'WS');

      expect(e.name).to.equal('NothingToExportError');
      expect(e.message).to.equal('Workspace WS has no assets of its own to export.');
    });
  });

  describe('a failed call', () => {
    const refusal = (): ExportApiError =>
      new ExportApiError(
        'INVALID_INPUT',
        'Specify targetVersion as <API version>.<two-digit patch>, for example 68.07.'
      );

    it('blames a --target-version below the org own version, not the org', async () => {
      client.exportMetadata.rejects(refusal());

      let e: SfError | undefined;
      try {
        await exportOne(client, 'Dashboard', 'Dash', { major: 60, patch: 0 });
      } catch (err) {
        e = err as SfError;
      }

      expect(e?.name).to.equal('VersionNotSupportedError');
      expect(e?.message).to.include('target version 60.00');
      expect(e?.message).to.not.include("org's own version");
    });

    it('still blames the org when it refuses its own version', async () => {
      client.exportMetadata.rejects(refusal());

      // The target is newer than the source org (68.07), so the org's own version is what was sent.
      let e: SfError | undefined;
      try {
        await exportOne(client, 'Dashboard', 'Dash', { major: 69, patch: 0 });
      } catch (err) {
        e = err as SfError;
      }

      expect(e?.name).to.equal('ExportFailedError');
      expect(e?.message).to.include("org's own version");
    });

    it('turns a closed gate into ExportApiUnavailable naming the source org', async () => {
      client.exportMetadata.rejects(new ExportApiError('RESOURCE_NOT_FOUND', 'Not found'));

      const e = await failure('Dashboard', 'Dash');

      expect(e.name).to.equal('ExportApiUnavailableError');
      expect(e.message).to.include('me@src.org');
    });

    it('turns an unknown asset into AssetNotFound', async () => {
      client.exportMetadata.rejects(new ExportApiError('RESOURCE_NOT_FOUND', "Dashboard Dash wasn't found."));

      const e = await failure('Dashboard', 'Dash');

      expect(e.name).to.equal('AssetNotFoundError');
      expect(e.message).to.equal("Dashboard Dash wasn't found.");
    });

    it('turns going over the asset limit into TooManyAssets', async () => {
      // Verbatim from AppAssetMetadataExportServiceImpl (core PR 171711), as ExportApiError.from leaves it
      // after removing the "Error Code: INVALID_INPUT\nMessage: " prefix.
      client.exportMetadata.rejects(
        ExportApiError.from(
          Object.assign(
            new Error(
              'Error Code: INVALID_INPUT\nMessage: This export would include more than 200 assets with their ' +
                'dependencies. Export fewer assets in each request, or export without includeDependencies.'
            ),
            { errorCode: 'INVALID_INPUT' }
          ),
          true
        )
      );

      const e = await failure('Dashboard', 'Dash', { withDependencies: true });

      expect(e.name).to.equal('TooManyAssetsError');
      expect(e.message).to.equal('The export would hold more than 200 assets with their dependencies.');
      expect(e.actions?.[0]).to.include('without --with-dependencies');
    });

    it('reports any other error as ExportFailed with the code and message', async () => {
      client.exportMetadata.rejects(new ExportApiError('INTERNAL_ERROR', "Couldn't export dashboard."));

      const e = await failure('Dashboard', 'Dash');

      expect(e.name).to.equal('ExportFailedError');
      expect(e.message).to.equal(
        "Export from source org me@src.org failed: INTERNAL_ERROR: Couldn't export dashboard."
      );
    });

    it('passes on an error that is not from the export API', async () => {
      const boom = new Error('socket hang up');
      client.exportMetadata.rejects(boom);

      expect(await failure('Dashboard', 'Dash')).to.equal(boom);
    });
  });

  describe('an unexpected zip', () => {
    it('fails like an unreadable zip when the export API answers 200 with JSON', async () => {
      client.exportMetadata.rejects(
        new ExportApiError('UNEXPECTED_RESPONSE', 'The export API did not return a zip file.')
      );

      const e = await failure('Dashboard', 'Dash');

      expect(e.name).to.equal('UnexpectedResponseError');
      expect(e.message).to.equal('Unexpected export API response: a JSON body instead of a zip file.');
    });

    it('fails when the answer is not a zip', async () => {
      client.exportMetadata.resolves(Buffer.from('<html>login</html>'));

      const e = await failure('Dashboard', 'Dash');

      expect(e.name).to.equal('UnexpectedResponseError');
      expect(e.message).to.include('not a readable zip');
    });

    it('fails when the zip has no manifest', async () => {
      serve([{ type: 'Dashboard', apiName: 'Dash' }], { files: { 'manifest.json': null } });

      const e = await failure('Dashboard', 'Dash');

      expect(e.name).to.equal('UnexpectedResponseError');
      expect(e.message).to.include('missing manifest.json');
    });

    it('fails when the org exports at another version than asked', async () => {
      serve([{ type: 'Dashboard', apiName: 'Dash' }], { exportVersion: '68.07' });

      const e = await failure('Dashboard', 'Dash');

      expect(e.name).to.equal('UnexpectedResponseError');
      expect(e.message).to.include('exported at 68.07, but 68.00 was requested');
    });

    it('fails when the zip lacks the requested asset', async () => {
      serve([{ type: 'Visualization', apiName: 'V1' }]);

      const e = await failure('Dashboard', 'Dash');

      expect(e.name).to.equal('UnexpectedResponseError');
      expect(e.message).to.include('Dashboard Dash is missing');
    });
  });

  it('writes versions, the request, reads and the file contents to the debug log', async () => {
    serve([
      { type: 'Dashboard', apiName: 'Dash', deps: [['Visualization', 'V1']] },
      { type: 'Visualization', apiName: 'V1', deps: [['SemanticModel', 'S1', 'Created']] },
    ]);
    const lines: string[] = [];

    await exportOne(client, 'Dashboard', 'Dash', at68, { withDependencies: true, debug: (m) => lines.push(m) });

    expect(lines[0]).to.equal('Source org 00Dsrc is at 68.07, target at 68.00: reading at 68.00 with REST v68.0');
    expect(lines).to.include('Exporting Dashboard Dash in one call, with dependencies');
    expect(lines).to.include('Read Dashboard Dash. Depends on: Visualization V1');
    expect(lines).to.include('Read Visualization V1 (dependency). Depends on: SemanticModel S1 (Created)');
    expect(lines.at(-1)).to.equal(
      'File has 2 asset(s): Visualization V1, Dashboard Dash. Target must already have: SemanticModel S1'
    );
  });
});

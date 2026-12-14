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
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from 'chai';
import sinon from 'sinon';
import { SfError } from '@salesforce/core';
import { readBundle } from '../../src/shared/bundle.js';
import { readExportZip } from '../../src/shared/exportZip.js';
import { exportAssets } from '../../src/shared/exporter.js';
import { importBundle, ImportOptions } from '../../src/shared/importer.js';
import { TableauClient } from '../../src/shared/tableauClient.js';
import { buildServerZip } from './zipFixture.js';

/**
 * A workspace export read back and imported, with both orgs stubbed: the workspace created a dashboard, which
 * uses a visualization it only references, and it also references a dashboard nothing in the file uses.
 */
describe('round trip: a workspace with referenced assets', () => {
  let source: sinon.SinonStubbedInstance<TableauClient>;
  let target: sinon.SinonStubbedInstance<TableauClient>;
  let options: ImportOptions;

  const exportToFile = async (): Promise<string> => {
    const zip = await buildServerZip(
      [
        {
          type: 'Workspace',
          apiName: 'Src_WS',
          deps: [
            ['Dashboard', 'Dash', 'Created'],
            ['Visualization', 'Shared_Viz', 'Referenced'],
            ['Dashboard', 'Blank_Dashboard', 'Referenced'],
          ],
        },
        {
          type: 'Dashboard',
          apiName: 'Dash',
          deps: [['Visualization', 'Shared_Viz']],
          payload: {
            name: 'Dash',
            widgets: { visualization_1: { type: 'visualization', source: { id: '1AKsrc', name: 'Shared_Viz' } } },
          },
        },
      ],
      { exportVersion: '68.00' }
    );
    source.getAnalyticsVersion.resolves({ major: 68, patch: 0 });
    source.exportMetadata.resolves(zip);
    const { zip: saved } = await exportAssets(source, [{ type: 'Workspace', apiName: 'Src_WS' }], {
      major: 68,
      patch: 0,
    });
    const file = join(await mkdtemp(join(tmpdir(), 'tn-roundtrip-')), 'export.zip');
    await writeFile(file, saved);
    return file;
  };

  beforeEach(() => {
    source = sinon.createStubInstance(TableauClient);
    Object.defineProperty(source, 'orgId', { value: '00Dsrc' });
    Object.defineProperty(source, 'username', { value: 'me@src.org' });
    target = sinon.createStubInstance(TableauClient);
    Object.defineProperty(target, 'username', { value: 'me@tgt.org' });
    target.getAnalyticsVersion.resolves({ major: 68, patch: 17 });
    target.findWorkspace.resolves({ id: '1Dytgt', name: 'Tgt_WS' });
    target.startMetadataImport.resolves({ jobId: 'JOB1', status: 'Queued', assets: [] });
    options = {
      destinationWorkspace: 'Tgt_WS',
      dryRun: false,
      overwrite: false,
      debug: () => {},
      timing: { sleep: async () => {}, now: () => 0 },
    };
  });

  it('sends the file it exported, byte for byte, and reports what the job did', async () => {
    const file = await exportToFile();
    const saved = await readFile(file);
    const bundle = await readBundle(file);
    expect(bundle.workspace?.referenced).to.deep.equal([
      { type: 'Visualization', name: 'Shared_Viz' },
      { type: 'Dashboard', name: 'Blank_Dashboard' },
    ]);
    target.getMetadataImport.resolves({
      jobId: 'JOB1',
      status: 'Succeeded',
      assets: [
        { apiName: 'Dash', type: 'Dashboard', status: 'Succeeded', operation: 'Create', targetId: '0FKnew' },
        {
          apiName: 'Shared_Viz',
          type: 'Visualization',
          status: 'Succeeded',
          operation: 'Reference',
          targetId: '1AKshared',
        },
        {
          apiName: 'Blank_Dashboard',
          type: 'Dashboard',
          status: 'Succeeded',
          operation: 'Reference',
          targetId: '0FKblank',
        },
      ],
    });

    const results = await importBundle(target, bundle, { ...options, zip: saved });

    expect(target.startMetadataImport.firstCall.args[0].equals(saved)).to.be.true;
    expect(results).to.deep.equal([
      { type: 'Dashboard', name: 'Dash', action: 'created', id: '0FKnew' },
      { type: 'Visualization', name: 'Shared_Viz', action: 'referenced', id: '1AKshared' },
      { type: 'Dashboard', name: 'Blank_Dashboard', action: 'referenced', id: '0FKblank' },
    ]);
  });

  it('imports the same assets from the JSON form of the file', async () => {
    const bundle = await readBundle(await exportToFile());
    target.getMetadataImport.resolves({
      jobId: 'JOB1',
      status: 'Succeeded',
      assets: [{ apiName: 'Dash', type: 'Dashboard', status: 'Succeeded', operation: 'Create', targetId: '0FKnew' }],
    });

    await importBundle(target, bundle, options);

    const sent = await readExportZip(target.startMetadataImport.firstCall.args[0]);
    expect(sent.entries.map((e) => `${e.manifest.type} ${e.manifest.apiName}`)).to.deep.equal(['Dashboard Dash']);
  });

  it('shows a missing referenced asset as the server reports it', async () => {
    const bundle = await readBundle(await exportToFile());
    target.getMetadataImport.resolves({
      jobId: 'JOB1',
      status: 'Failed',
      assets: [
        {
          apiName: 'Blank_Dashboard',
          type: 'Dashboard',
          status: 'Failed',
          errorCode: 'MissingReferencedAssets',
          message: 'Dashboard Blank_Dashboard',
        },
      ],
    });

    try {
      await importBundle(target, bundle, options);
      expect.fail('expected the import to fail');
    } catch (e) {
      expect((e as SfError).name).to.equal('MissingReferencedAssetsError');
      expect((e as SfError).message).to.include('Dashboard Blank_Dashboard');
    }
  });
});

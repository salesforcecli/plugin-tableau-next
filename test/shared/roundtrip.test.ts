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
import { SfError } from '@salesforce/core';
import { readBundle } from '../../src/shared/bundle.js';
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
    target.getAnalyticsVersion.resolves({ major: 68, patch: 0 });
    target.findWorkspace.resolves({ id: '1Dytgt', name: 'Tgt_WS' });
    target.getWorkspaceAssets.resolves(new Map());
    target.addReferencedAsset.resolves(true);
    target.findSemanticModel.resolves(undefined);
    target.findAsset.resolves(undefined);
    target.findAsset.withArgs('Visualization', 'Shared_Viz').resolves({ id: '1AKshared' });
    target.findAsset.withArgs('Dashboard', 'Blank_Dashboard').resolves({ id: '0FKblank' });
    target.createAsset.resolves({ id: '0FKnew' });
    options = { destinationWorkspace: 'Tgt_WS', dryRun: false, overwrite: false, log: () => {} };
  });

  it('exports the references, and the import adds them to the target workspace as Referenced', async () => {
    const bundle = await readBundle(await exportToFile());

    expect(bundle.workspace?.referenced).to.deep.equal([
      { type: 'Visualization', name: 'Shared_Viz' },
      { type: 'Dashboard', name: 'Blank_Dashboard' },
    ]);

    const results = await importBundle(target, bundle, options);

    expect(results).to.deep.equal([
      { type: 'Dashboard', name: 'Dash', action: 'created', id: '0FKnew' },
      { type: 'Visualization', name: 'Shared_Viz', action: 'referenced', id: '1AKshared' },
      { type: 'Dashboard', name: 'Blank_Dashboard', action: 'referenced', id: '0FKblank' },
    ]);
    expect(target.addReferencedAsset.args).to.deep.equal([
      ['1Dytgt', 'Visualization', '1AKshared'],
      ['1Dytgt', 'Dashboard', '0FKblank'],
    ]);
  });

  it('leaves them as they are when the import is run again', async () => {
    const bundle = await readBundle(await exportToFile());
    target.getWorkspaceAssets.resolves(
      new Map([
        ['0FKnew', 'Created'],
        ['1AKshared', 'Referenced'],
        ['0FKblank', 'Referenced'],
      ])
    );
    target.findAsset.withArgs('Dashboard', 'Dash').resolves({ id: '0FKnew' });
    options.overwrite = true;
    target.updateAsset.resolves({ id: '0FKnew' });

    const results = await importBundle(target, bundle, options);

    expect(results.map((r) => r.action)).to.deep.equal(['updated', 'already-referenced', 'already-referenced']);
    expect(target.addReferencedAsset.called).to.be.false;
  });

  it('fails the pre-write check when a referenced asset nothing uses is missing from the target org', async () => {
    const bundle = await readBundle(await exportToFile());
    target.findAsset.withArgs('Dashboard', 'Blank_Dashboard').resolves(undefined);

    try {
      await importBundle(target, bundle, options);
      expect.fail('expected the import to fail');
    } catch (e) {
      expect((e as SfError).name).to.equal('MissingReferencedAssetsError');
      expect((e as SfError).message).to.include('  - Dashboard Blank_Dashboard');
    }
    expect(target.createAsset.called || target.addReferencedAsset.called).to.be.false;
  });

  it('fails the pre-write check when the visualization the dashboard uses is missing too', async () => {
    const bundle = await readBundle(await exportToFile());
    target.findAsset.withArgs('Visualization', 'Shared_Viz').resolves(undefined);

    try {
      await importBundle(target, bundle, options);
      expect.fail('expected the import to fail');
    } catch (e) {
      expect((e as SfError).name).to.equal('MissingDependenciesError');
      expect((e as SfError).message).to.include('  - Visualization Shared_Viz');
    }
    expect(target.createAsset.called || target.addReferencedAsset.called).to.be.false;
  });
});

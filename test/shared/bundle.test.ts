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
import { SfError } from '@salesforce/core';
import {
  BundleAsset,
  bundleProblem,
  externalDependencies,
  importOrder,
  readBundle,
  requiredInTarget,
} from '../../src/shared/bundle.js';
import { buildServerZip } from './zipFixture.js';

const asset = {
  type: 'Visualization',
  sourceId: '1AKsrc',
  name: 'Sales_By_Category',
  label: 'Sales by Category',
  dependencies: [{ type: 'SemanticModel', name: 'Superstore_Sales' }],
  definition: { name: 'Sales_By_Category' },
};
const valid = { formatVersion: 1, exportedAt: 'x', source: {}, exportedAtVersion: '68.07', assets: [asset] };

describe('bundle validation', () => {
  it('accepts a valid file', () => {
    expect(bundleProblem(valid)).to.be.undefined;
  });

  it('accepts assets without a source id', () => {
    const { sourceId, ...withoutId } = asset;
    expect(sourceId).to.be.a('string');
    expect(bundleProblem({ ...valid, assets: [withoutId] })).to.be.undefined;
  });

  it('accepts a workspace export at the same format version', () => {
    expect(bundleProblem({ ...valid, workspace: { name: 'WS', label: 'Sales' } })).to.be.undefined;
  });

  for (const [what, bad, problem] of [
    ['not an object', [], /JSON object/],
    ['wrong format version', { ...valid, formatVersion: 2 }, /formatVersion 1/],
    ['no assets', { ...valid, assets: [] }, /missing assets/],
    ['unknown asset type', { ...valid, assets: [{ ...asset, type: 'Lens' }] }, /assets\[0\]: unsupported type "Lens"/],
    ['asset without definition', { ...valid, assets: [{ ...asset, definition: 'x' }] }, /missing definition/],
    [
      'malformed dependency',
      { ...valid, assets: [{ ...asset, dependencies: [{ type: 'SemanticModel' }] }] },
      /invalid dependencies/,
    ],
  ] as const) {
    it(`rejects ${what}`, () => {
      expect(bundleProblem(bad)).to.match(problem);
    });
  }

  it('keeps the parse error as the cause', async () => {
    const path = join(await mkdtemp(join(tmpdir(), 'tn-')), 'broken.json');
    await writeFile(path, '{not json');
    try {
      await readBundle(path);
      expect.fail('expected InvalidExportFileError');
    } catch (e) {
      expect((e as SfError).name).to.equal('InvalidExportFileError');
      expect((e as SfError).cause).to.be.instanceOf(SyntaxError);
    }
  });
});

describe('readBundle', () => {
  const tempFile = async (name: string, content: string | Buffer): Promise<string> => {
    const path = join(await mkdtemp(join(tmpdir(), 'tn-')), name);
    await writeFile(path, content);
    return path;
  };

  it('reads the export zip', async () => {
    const zip = await buildServerZip(
      [
        {
          type: 'Visualization',
          apiName: 'Sales_By_Category',
          label: 'Sales by Category',
          deps: [['SemanticModel', 'Superstore_Sales']],
          payload: { name: 'Sales_By_Category', workspace: { name: 'Sales_WS' } },
        },
        { type: 'SemanticModel', apiName: 'Superstore_Sales' },
      ],
      { exportVersion: '68.07', exportedDate: '2026-10-08T22:15:00Z' }
    );
    const bundle = await readBundle(await tempFile('export_20261008T221500Z.zip', zip));
    expect(bundle.formatVersion).to.equal(1);
    expect(bundle.exportedAt).to.equal('2026-10-08T22:15:00Z');
    expect(bundle.exportedAtVersion).to.equal('68.07');
    expect(bundle).not.to.have.property('source');
    expect(bundle.assets.map((a) => [a.type, a.name])).to.deep.equal([
      ['Visualization', 'Sales_By_Category'],
      ['SemanticModel', 'Superstore_Sales'],
    ]);
    expect(bundle.assets[0].sourceWorkspace).to.equal('Sales_WS');
    expect(bundle.assets[0].dependencies).to.deep.equal([{ type: 'SemanticModel', name: 'Superstore_Sales' }]);
  });

  it('reads a zip regardless of the file extension', async () => {
    const zip = await buildServerZip([{ type: 'SemanticModel', apiName: 'M' }]);
    expect((await readBundle(await tempFile('renamed.json', zip))).assets).to.have.length(1);
  });

  it('reports an invalid zip as InvalidExportFile naming the file and the problem', async () => {
    const path = await tempFile(
      'export.zip',
      await buildServerZip([{ type: 'SemanticModel', apiName: 'M' }], { exportVersion: '68.7' })
    );
    try {
      await readBundle(path);
      expect.fail('expected InvalidExportFile');
    } catch (e) {
      const error = e as SfError;
      expect(error.name).to.equal('InvalidExportFileError');
      expect(error.message).to.include(path);
      expect(error.message).to.include('is not a valid tableau-next export file');
      expect(error.message).to.include('exportVersion "68.7"');
    }
  });

  it('reports a zip missing its manifest as InvalidExportFile', async () => {
    const path = await tempFile(
      'export.zip',
      await buildServerZip([{ type: 'SemanticModel', apiName: 'M' }], { files: { 'manifest.json': null } })
    );
    try {
      await readBundle(path);
      expect.fail('expected InvalidExportFile');
    } catch (e) {
      expect((e as SfError).name).to.equal('InvalidExportFileError');
      expect((e as SfError).message).to.include(
        `${path} is not a valid tableau-next export file: missing manifest.json`
      );
    }
  });

  it('reports a zip that holds only a workspace as InvalidExportFile: missing assets', async () => {
    const path = await tempFile('export.zip', await buildServerZip([{ type: 'Workspace', apiName: 'Empty_WS' }]));
    try {
      await readBundle(path);
      expect.fail('expected InvalidExportFile');
    } catch (e) {
      expect((e as SfError).name).to.equal('InvalidExportFileError');
      expect((e as SfError).message).to.include(`${path} is not a valid tableau-next export file: missing assets`);
    }
  });

  it('still reads the JSON file earlier versions wrote', async () => {
    const legacy = {
      formatVersion: 1,
      exportedAt: '2025-06-01T00:00:00Z',
      source: { orgId: '00Dxx', instanceUrl: 'https://example.my.salesforce.com', analyticsVersion: '66.0' },
      exportedAtVersion: '66.0',
      assets: [asset],
    };
    const bundle = await readBundle(await tempFile('Sales_By_Category.json', JSON.stringify(legacy)));
    expect(bundle).to.deep.equal(legacy);
  });

  it('reports a legacy JSON file that is not a bundle as InvalidExportFile', async () => {
    const path = await tempFile('bad.json', JSON.stringify({ formatVersion: 2 }));
    try {
      await readBundle(path);
      expect.fail('expected InvalidExportFile');
    } catch (e) {
      expect((e as SfError).name).to.equal('InvalidExportFileError');
      expect((e as SfError).message).to.include(path);
    }
  });

  it('reports a missing file as unreadable', async () => {
    const path = join(await mkdtemp(join(tmpdir(), 'tn-')), 'missing.zip');
    try {
      await readBundle(path);
      expect.fail('expected InvalidExportFileError');
    } catch (e) {
      expect((e as SfError).name).to.equal('InvalidExportFileError');
      expect((e as SfError).message).to.include(`Could not read export file ${path}`);
    }
  });
});

describe('importOrder', () => {
  const a = (type: BundleAsset['type'], name: string, deps: string[] = []): BundleAsset => ({
    type,
    name,
    sourceId: name,
    label: name,
    definition: {},
    dependencies: deps.map((d) => ({ type: 'SemanticModel', name: d })),
  });

  it('puts models first, base models before extensions, then visualizations and dashboards', () => {
    const order = importOrder([
      a('Dashboard', 'D'),
      a('Visualization', 'V', ['Ext']),
      a('SemanticModel', 'Ext', ['Base']),
      a('SemanticModel', 'Base'),
    ]);
    expect(order.map((x) => x.name)).to.deep.equal(['Base', 'Ext', 'V', 'D']);
  });

  it('puts Data Apps last', () => {
    const order = importOrder([a('DataApp', 'A', ['M']), a('Dashboard', 'D'), a('SemanticModel', 'M')]);
    expect(order.map((x) => x.name)).to.deep.equal(['M', 'D', 'A']);
  });

  it('places a base model first even when the extension spells its name in another case', () => {
    const order = importOrder([a('SemanticModel', 'Ext', ['BASE']), a('SemanticModel', 'Base')]);
    expect(order.map((x) => x.name)).to.deep.equal(['Base', 'Ext']);
  });

  it('does not ask the target for a dependency the file holds under another case', () => {
    expect(
      externalDependencies([a('Visualization', 'V', ['sales_sdm', 'Other']), a('SemanticModel', 'Sales_SDM')])
    ).to.deep.equal([{ type: 'SemanticModel', name: 'Other' }]);
  });
});

describe('workspace.referenced', () => {
  const withReferenced = (referenced: unknown): unknown => ({
    ...valid,
    workspace: { name: 'WS', label: 'Sales', referenced },
  });

  it('accepts a list of assets with a known type and a name, or none', () => {
    expect(
      bundleProblem(
        withReferenced([
          { type: 'Dashboard', name: 'Blank_Dashboard' },
          { type: 'Visualization', name: 'V' },
          { type: 'SemanticModel', name: 'M' },
        ])
      )
    ).to.be.undefined;
    expect(bundleProblem(withReferenced([]))).to.be.undefined;
    expect(bundleProblem(withReferenced(undefined))).to.be.undefined;
  });

  it('rejects anything else', () => {
    for (const bad of [
      'Dash',
      [{ type: 'Workspace', name: 'WS' }],
      [{ type: 'Dashboard', name: '' }],
      [{ type: 'Dashboard' }],
      [null],
    ]) {
      expect(bundleProblem(withReferenced(bad)), JSON.stringify(bad)).to.include('workspace.referenced');
    }
  });
});

describe('requiredInTarget', () => {
  const a = (type: BundleAsset['type'], name: string, deps: string[] = []): BundleAsset => ({
    type,
    name,
    label: name,
    dependencies: deps.map((d) => ({ type: 'Visualization', name: d })),
    definition: {},
  });

  it('lists the external dependencies and the references once each, and not what the file holds', () => {
    const needs = requiredInTarget({
      assets: [a('Dashboard', 'Dash', ['Shared_Viz', 'In_File']), a('Visualization', 'In_File')],
      workspace: {
        name: 'WS',
        label: 'WS',
        referenced: [
          { type: 'Visualization', name: 'shared_viz' },
          { type: 'Dashboard', name: 'Blank_Dashboard' },
        ],
      },
    });

    expect(needs).to.deep.equal([
      { type: 'Visualization', name: 'Shared_Viz' },
      { type: 'Dashboard', name: 'Blank_Dashboard' },
    ]);
  });

  it('is the external dependencies when there is no workspace', () => {
    expect(requiredInTarget({ assets: [a('Dashboard', 'Dash', ['V'])] })).to.deep.equal([
      { type: 'Visualization', name: 'V' },
    ]);
  });
});

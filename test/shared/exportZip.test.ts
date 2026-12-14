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
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { expect } from 'chai';
import JSZip from 'jszip';
import sinon from 'sinon';
import {
  bundleFromExportZip,
  ExportZipError,
  exportZipFileName,
  isZip,
  readExportZip,
  ZIP_LIMITS,
  zipPath,
} from '../../src/shared/exportZip.js';
import { externalDependencies, importOrder } from '../../src/shared/bundle.js';
import { remap } from '../../src/shared/importer.js';
import { checkExportZip } from '../../src/shared/metadataExport.js';
import { buildServerZip, ZipAssetSpec, ZipOptions } from './zipFixture.js';

const viz: ZipAssetSpec = {
  type: 'Visualization',
  apiName: 'Sales_By_Category',
  label: 'Sales by Category',
  deps: [['SemanticModel', 'Superstore_Sales', 'Referenced']],
  payload: { name: 'Sales_By_Category', workspace: { name: 'Sales_WS' } },
};
const model: ZipAssetSpec = { type: 'SemanticModel', apiName: 'Superstore_Sales', label: 'Superstore Sales' };

async function zipError(assets: ZipAssetSpec[], options: ZipOptions = {}): Promise<ExportZipError> {
  return readError(await buildServerZip(assets, options));
}

async function readError(bytes: Buffer): Promise<ExportZipError> {
  try {
    await readExportZip(bytes);
  } catch (e) {
    expect(e).to.be.instanceOf(ExportZipError);
    return e as ExportZipError;
  }
  return expect.fail('expected ExportZipError');
}

const setAsset =
  (field: string, value: unknown, index = 0) =>
  (manifest: Record<string, unknown>): void => {
    (manifest.assets as Array<Record<string, unknown>>)[index][field] = value;
  };

describe('exportZip', () => {
  describe('isZip', () => {
    it('recognizes a zip by its local file header', async () => {
      expect(isZip(await buildServerZip([model]))).to.be.true;
    });

    it('rejects JSON, short and empty buffers', () => {
      expect(isZip(Buffer.from('{"formatVersion":1}'))).to.be.false;
      expect(isZip(Buffer.from([0x50, 0x4b, 0x03]))).to.be.false;
      expect(isZip(Buffer.alloc(0))).to.be.false;
    });
  });

  describe('zipPath', () => {
    it('uses the server folder for each type', () => {
      expect(zipPath('Workspace', 'WS')).to.equal('workspaces/WS/');
      expect(zipPath('Dashboard', 'D')).to.equal('dashboards/D/');
      expect(zipPath('Visualization', 'V')).to.equal('visualizations/V/');
      expect(zipPath('SemanticModel', 'M')).to.equal('semanticModels/M/');
      expect(zipPath('DataApp', 'A')).to.equal('dataApps/A/');
    });
  });

  describe('exportZipFileName', () => {
    it('formats the exported date like the server', () => {
      expect(exportZipFileName('2026-10-08T22:15:03Z')).to.equal('export_20261008T221503Z.zip');
    });

    it('converts an offset date to UTC', () => {
      expect(exportZipFileName('2026-10-08T22:15:03.250-02:00')).to.equal('export_20261009T001503Z.zip');
    });

    it('falls back to the current time for an invalid or empty date', () => {
      for (const date of ['not a date', '']) {
        expect(exportZipFileName(date)).to.match(/^export_\d{8}T\d{6}Z\.zip$/);
      }
    });
  });

  describe('readExportZip', () => {
    it('reads the manifest and every entry', async () => {
      const result = await readExportZip(
        await buildServerZip([viz, model], { includeDependencies: true, exportedDate: '2026-10-08T22:15:00Z' })
      );
      expect(result.manifest).to.deep.equal({
        exportVersion: '68.00',
        exportedDate: '2026-10-08T22:15:00Z',
        includeDependencies: true,
        assets: [
          {
            apiName: 'Sales_By_Category',
            type: 'Visualization',
            path: 'visualizations/Sales_By_Category/',
            requested: true,
          },
          {
            apiName: 'Superstore_Sales',
            type: 'SemanticModel',
            path: 'semanticModels/Superstore_Sales/',
            requested: false,
          },
        ],
      });
      expect(result.entries).to.have.length(2);
      expect(result.entries[0].metadata).to.deep.equal({
        exportVersion: '68.00',
        apiName: 'Sales_By_Category',
        type: 'Visualization',
        label: 'Sales by Category',
        dependencies: [{ apiName: 'Superstore_Sales', type: 'SemanticModel', assetUsageType: 'Referenced' }],
      });
      expect(result.entries[0].payload).to.deep.equal(viz.payload);
      expect(result.entries[1].payload).to.deep.equal({ name: 'Superstore_Sales', label: 'Superstore Sales' });
    });

    it('ignores entries the manifest does not name', async () => {
      const result = await readExportZip(await buildServerZip([model], { files: { 'extra/notes.txt': 'hello' } }));
      expect(result.entries.map((e) => e.manifest.apiName)).to.deep.equal(['Superstore_Sales']);
    });

    it('treats missing metadata dependencies as none', async () => {
      const bytes = await buildServerZip([model], {
        files: {
          'semanticModels/Superstore_Sales/metadata.json': JSON.stringify({
            apiName: 'Superstore_Sales',
            type: 'SemanticModel',
          }),
        },
      });
      const [entry] = (await readExportZip(bytes)).entries;
      expect(entry.metadata).to.deep.equal({ apiName: 'Superstore_Sales', type: 'SemanticModel', dependencies: [] });
    });

    it('rejects bytes that are not a zip', async () => {
      expect((await readError(Buffer.from('not a zip at all'))).message).to.match(/not a readable zip/);
    });

    it('rejects a zip without a manifest', async () => {
      expect((await zipError([model], { files: { 'manifest.json': null } })).message).to.equal('missing manifest.json');
    });

    it('rejects a manifest that is not valid JSON', async () => {
      const e = await zipError([model], { files: { 'manifest.json': '{nope' } });
      expect(e.message).to.equal('manifest.json is not valid JSON');
      expect(e.cause).to.be.instanceOf(SyntaxError);
    });

    it('rejects a manifest that is not an object', async () => {
      expect((await zipError([model], { files: { 'manifest.json': '[]' } })).message).to.equal(
        'manifest.json is not a JSON object'
      );
    });

    for (const version of ['68.7', '68', 'v68.00', '68.000']) {
      it(`rejects exportVersion ${version}`, async () => {
        expect((await zipError([model], { exportVersion: version })).message).to.match(
          new RegExp(`exportVersion "${version.replace('.', '\\.')}"`)
        );
      });
    }

    it('rejects a manifest without exportVersion', async () => {
      const e = await zipError([model], { mutateManifest: (m) => delete m.exportVersion });
      expect(e.message).to.match(/exportVersion undefined/);
    });

    it('rejects a manifest with no assets', async () => {
      expect((await zipError([])).message).to.equal('manifest.json lists no assets');
      expect((await zipError([model], { mutateManifest: (m) => (m.assets = 'x') })).message).to.equal(
        'manifest.json lists no assets'
      );
    });

    it('rejects an unsupported type', async () => {
      expect((await zipError([model], { mutateManifest: setAsset('type', 'Lens') })).message).to.equal(
        'manifest.json assets[0] has an unsupported type "Lens"'
      );
    });

    it('rejects a manifest asset that is not an object', async () => {
      expect((await zipError([model], { mutateManifest: (m) => (m.assets = ['x']) })).message).to.match(
        /assets\[0\] has an unsupported type "x"/
      );
    });

    for (const apiName of ['1Starts_With_Digit', 'Double__Underscore', 'Trailing_', '../escape', '', 42]) {
      it(`rejects apiName ${JSON.stringify(apiName)}`, async () => {
        expect((await zipError([model], { mutateManifest: setAsset('apiName', apiName) })).message).to.equal(
          `manifest.json assets[0] has an invalid apiName ${JSON.stringify(apiName)}`
        );
      });
    }

    it('rejects a path that is not where the server puts the asset', async () => {
      const e = await zipError([model], { mutateManifest: setAsset('path', 'visualizations/Superstore_Sales/') });
      expect(e.message).to.equal(
        'manifest.json assets[0] has path "visualizations/Superstore_Sales/", expected "semanticModels/Superstore_Sales/"'
      );
    });

    it('rejects the same asset listed twice, ignoring case', async () => {
      const e = await zipError([model, { ...model, apiName: 'SUPERSTORE_SALES' }]);
      expect(e.message).to.equal('manifest.json lists SemanticModel SUPERSTORE_SALES twice');
    });

    it('accepts the same apiName with different types', async () => {
      const result = await readExportZip(
        await buildServerZip([model, { type: 'Visualization', apiName: model.apiName }])
      );
      expect(result.entries).to.have.length(2);
    });

    it('rejects a missing metadata.json', async () => {
      expect(
        (await zipError([model], { files: { 'semanticModels/Superstore_Sales/metadata.json': null } })).message
      ).to.equal('missing semanticModels/Superstore_Sales/metadata.json');
    });

    it('rejects a missing payload.json', async () => {
      expect(
        (await zipError([model], { files: { 'semanticModels/Superstore_Sales/payload.json': null } })).message
      ).to.equal('missing semanticModels/Superstore_Sales/payload.json');
    });

    it('rejects metadata that is not an object', async () => {
      expect(
        (await zipError([model], { files: { 'semanticModels/Superstore_Sales/metadata.json': '"x"' } })).message
      ).to.equal('semanticModels/Superstore_Sales/metadata.json is not a JSON object');
    });

    for (const [what, metadata] of [
      ['type', { apiName: 'Superstore_Sales', type: 'Visualization' }],
      ['apiName', { apiName: 'Other_Model', type: 'SemanticModel' }],
    ] as const) {
      it(`rejects metadata for a different ${what}`, async () => {
        const e = await zipError([model], {
          files: { 'semanticModels/Superstore_Sales/metadata.json': JSON.stringify(metadata) },
        });
        expect(e.message).to.equal(
          `semanticModels/Superstore_Sales/metadata.json is for ${metadata.type} ${metadata.apiName}, not the manifest's asset`
        );
      });
    }

    for (const [what, dependencies] of [
      ['not an array', { apiName: 'X', type: 'SemanticModel' }],
      ['an unsupported type', [{ apiName: 'X', type: 'Lens' }]],
      ['no apiName', [{ type: 'SemanticModel' }]],
      ['an empty apiName', [{ apiName: '', type: 'SemanticModel' }]],
      ['a non-object', ['X']],
    ] as const) {
      it(`rejects dependencies with ${what}`, async () => {
        const e = await zipError([model], {
          files: {
            'semanticModels/Superstore_Sales/metadata.json': JSON.stringify({
              apiName: 'Superstore_Sales',
              type: 'SemanticModel',
              dependencies,
            }),
          },
        });
        expect(e.message).to.equal('semanticModels/Superstore_Sales/metadata.json has invalid dependencies');
      });
    }

    for (const payload of ['[]', '"x"', 'null']) {
      it(`rejects payload ${payload}`, async () => {
        expect(
          (await zipError([model], { files: { 'semanticModels/Superstore_Sales/payload.json': payload } })).message
        ).to.equal('semanticModels/Superstore_Sales/payload.json is not a JSON object');
      });
    }

    it('rejects a payload that is not valid JSON', async () => {
      expect(
        (await zipError([model], { files: { 'semanticModels/Superstore_Sales/payload.json': '{bad' } })).message
      ).to.equal('semanticModels/Superstore_Sales/payload.json is not valid JSON');
    });

    describe('limits', () => {
      const saved = { ...ZIP_LIMITS };
      afterEach(() => Object.assign(ZIP_LIMITS, saved));

      it('rejects too many entries', async () => {
        ZIP_LIMITS.maxEntries = 2;
        expect((await zipError([model])).message).to.equal('more than 2 entries');
      });

      it('accepts exactly the maximum number of entries', async () => {
        ZIP_LIMITS.maxEntries = 3;
        expect((await readExportZip(await buildServerZip([model]))).entries).to.have.length(1);
      });

      it('rejects an entry that is too large', async () => {
        ZIP_LIMITS.maxEntryBytes = 1000;
        const e = await zipError([{ ...model, payload: { name: 'x', big: 'a'.repeat(2000) } }]);
        expect(e.message).to.equal('semanticModels/Superstore_Sales/payload.json is too large');
      });

      it('rejects an entry that inflates past the limit while its header claims it is small', async () => {
        ZIP_LIMITS.maxEntryBytes = 1000;
        const honest = await buildServerZip([{ ...model, payload: { name: 'x', big: 'a'.repeat(200_000) } }]);
        const bytes = withDeclaredSize(honest, 'semanticModels/Superstore_Sales/payload.json', 10);

        const e = await readError(bytes);

        // Not jszip's own size-mismatch error, which comes only after the whole entry is inflated.
        expect(e.message).to.equal('semanticModels/Superstore_Sales/payload.json is too large');
      });

      it('can read the declared size it checks before inflating', async () => {
        // The early check reads jszip internals; fail loudly if a jszip upgrade moves them.
        const zip = await JSZip.loadAsync(await buildServerZip([model]));
        const file = zip.file('manifest.json') as unknown as { _data?: { uncompressedSize?: unknown } };
        // eslint-disable-next-line no-underscore-dangle
        expect(file._data?.uncompressedSize).to.be.a('number').greaterThan(0);
      });

      it('rejects an oversized entry by its declared size without inflating it', async () => {
        ZIP_LIMITS.maxEntryBytes = 1000;
        const bytes = await buildServerZip([{ ...model, payload: { name: 'x', big: 'a'.repeat(2000) } }]);
        const zip = await JSZip.loadAsync(bytes);
        const payload = zip.file('semanticModels/Superstore_Sales/payload.json') as JSZip.JSZipObject;
        const proto = Object.getPrototypeOf(payload) as JSZip.JSZipObject;
        const nodeStream = sinon.spy(proto, 'nodeStream');
        const async = sinon.spy(proto, 'async');
        try {
          const e = await readError(bytes);
          expect(e.message).to.equal('semanticModels/Superstore_Sales/payload.json is too large');
        } finally {
          nodeStream.restore();
          async.restore();
        }
        const calls = [...nodeStream.thisValues, ...async.thisValues].map((f) => (f as JSZip.JSZipObject).name);
        expect(calls).to.include('manifest.json'); // the spies did see the reads
        expect(calls.filter((c) => c.endsWith('payload.json'))).to.deep.equal([]);
      });

      it('rejects entries that are too large together', async () => {
        ZIP_LIMITS.maxTotalBytes = 1500;
        const big = (apiName: string): ZipAssetSpec => ({ ...model, apiName, payload: { big: 'a'.repeat(600) } });
        const e = await zipError([big('Model_A'), big('Model_B')]);
        expect(e.message).to.equal('semanticModels/Model_B/payload.json is too large');
      });
    });
  });

  describe('bundleFromExportZip', () => {
    it('maps a workspace export to bundle.workspace and the assets it holds', async () => {
      const dash: ZipAssetSpec = {
        type: 'Dashboard',
        apiName: 'Sales_Dash',
        label: 'Sales Dash',
        deps: [
          ['Workspace', 'Sales_WS'],
          ['Visualization', 'Sales_By_Category', 'Created'],
        ],
        payload: { name: 'Sales_Dash', workspaceIdOrApiName: 'Sales_WS' },
      };
      const bytes = await buildServerZip(
        [{ type: 'Workspace', apiName: 'Sales_WS', label: 'Sales' }, dash, viz, model],
        { exportedDate: '2026-10-08T22:15:00Z', exportVersion: '68.07', includeDependencies: true }
      );
      const bundle = bundleFromExportZip(await readExportZip(bytes));
      expect(bundle).to.deep.equal({
        formatVersion: 1,
        exportedAt: '2026-10-08T22:15:00Z',
        exportedAtVersion: '68.07',
        workspace: { name: 'Sales_WS', label: 'Sales' },
        assets: [
          {
            type: 'Dashboard',
            name: 'Sales_Dash',
            label: 'Sales Dash',
            sourceWorkspace: 'Sales_WS',
            dependencies: [{ type: 'Visualization', name: 'Sales_By_Category' }],
            definition: dash.payload,
          },
          {
            type: 'Visualization',
            name: 'Sales_By_Category',
            label: 'Sales by Category',
            sourceWorkspace: 'Sales_WS',
            dependencies: [{ type: 'SemanticModel', name: 'Superstore_Sales' }],
            definition: viz.payload,
          },
          {
            type: 'SemanticModel',
            name: 'Superstore_Sales',
            label: 'Superstore Sales',
            dependencies: [],
            definition: { name: 'Superstore_Sales', label: 'Superstore Sales' },
          },
        ],
      });
    });

    it('leaves workspace out when none was exported', async () => {
      const bundle = bundleFromExportZip(await readExportZip(await buildServerZip([viz, model])));
      expect(bundle).not.to.have.property('workspace');
      expect(bundle.assets.map((a) => a.name)).to.deep.equal(['Sales_By_Category', 'Superstore_Sales']);
    });

    it("names a dependency in the file by the manifest's apiName, whatever case metadata.json uses", async () => {
      const bytes = await buildServerZip([
        {
          type: 'Dashboard',
          apiName: 'D',
          deps: [
            ['Visualization', 'sales_viz', 'Created'],
            ['SemanticModel', 'OTHER_SDM', 'Referenced'],
          ],
        },
        { type: 'Visualization', apiName: 'Sales_Viz', deps: [['SemanticModel', 'sales_sdm', 'Created']] },
        { type: 'SemanticModel', apiName: 'Sales_SDM' },
      ]);
      const bundle = bundleFromExportZip(await readExportZip(bytes));
      expect(bundle.assets.map((a) => a.dependencies)).to.deep.equal([
        // Not in the file: kept as written, for import to look up in the target.
        [
          { type: 'Visualization', name: 'Sales_Viz' },
          { type: 'SemanticModel', name: 'OTHER_SDM' },
        ],
        [{ type: 'SemanticModel', name: 'Sales_SDM' }],
        [],
      ]);
      expect(externalDependencies(bundle.assets)).to.deep.equal([{ type: 'SemanticModel', name: 'OTHER_SDM' }]);
    });

    it('falls back to the apiName when the label is missing or empty', async () => {
      const bytes = await buildServerZip([model, { type: 'Workspace', apiName: 'WS' }], {
        files: {
          'semanticModels/Superstore_Sales/metadata.json': JSON.stringify({
            apiName: 'Superstore_Sales',
            type: 'SemanticModel',
            label: '',
          }),
          'workspaces/WS/metadata.json': JSON.stringify({ apiName: 'WS', type: 'Workspace' }),
        },
      });
      const bundle = bundleFromExportZip(await readExportZip(bytes));
      expect(bundle.assets[0].label).to.equal('Superstore_Sales');
      expect(bundle.workspace).to.deep.equal({ name: 'WS', label: 'WS' });
    });

    it('omits sourceWorkspace when the payload has none, and never sets it on models', async () => {
      const bytes = await buildServerZip([
        { type: 'Visualization', apiName: 'V', payload: { name: 'V' } },
        { type: 'Dashboard', apiName: 'D', payload: { name: 'D', workspaceIdOrApiName: '' } },
        { type: 'SemanticModel', apiName: 'M', payload: { name: 'M', workspaceIdOrApiName: 'WS' } },
      ]);
      const bundle = bundleFromExportZip(await readExportZip(bytes));
      for (const asset of bundle.assets) {
        expect(asset).not.to.have.property('sourceWorkspace');
      }
    });

    it('keeps only semantic model and visualization dependencies', async () => {
      const bytes = await buildServerZip([
        {
          type: 'Dashboard',
          apiName: 'D',
          deps: [
            ['Workspace', 'WS'],
            ['Dashboard', 'Other_Dash'],
            ['Visualization', 'V', 'Referenced'],
            ['SemanticModel', 'M', null],
          ],
        },
      ]);
      const [dash] = bundleFromExportZip(await readExportZip(bytes)).assets;
      expect(dash.dependencies).to.deep.equal([
        { type: 'Visualization', name: 'V' },
        { type: 'SemanticModel', name: 'M' },
      ]);
    });

    it('keeps the manifest order', async () => {
      const bytes = await buildServerZip([
        { type: 'SemanticModel', apiName: 'M' },
        { type: 'Dashboard', apiName: 'D' },
        { type: 'Visualization', apiName: 'V' },
      ]);
      const bundle = bundleFromExportZip(await readExportZip(bytes));
      expect(bundle.assets.map((a) => a.name)).to.deep.equal(['M', 'D', 'V']);
    });
  });
});

/**
 * The zip with `name`'s uncompressed size rewritten in its local header and central directory entry, as a
 * crafted zip would understate it.
 */
function withDeclaredSize(zip: Buffer, name: string, size: number): Buffer {
  const out = Buffer.from(zip);
  const fileName = Buffer.from(name, 'utf8');
  for (let i = 0; i + 4 <= out.length; i++) {
    const signature = out.readUInt32LE(i);
    if (signature === 0x04034b50 && out.subarray(i + 30, i + 30 + fileName.length).equals(fileName)) {
      out.writeUInt32LE(size, i + 22);
    } else if (signature === 0x02014b50 && out.subarray(i + 46, i + 46 + fileName.length).equals(fileName)) {
      out.writeUInt32LE(size, i + 24);
    }
  }
  return out;
}

describe('a zip from the metadata-export API', () => {
  // A --workspace export with dependencies, as a 68.07 org returned it (docs/exportFile.zip).
  const read = async (): Promise<Awaited<ReturnType<typeof readExportZip>>> =>
    readExportZip(await readFile(resolve('test/fixtures/metadata-export-workspace.zip')));

  it('reads, and passes the checks for the request that produced it', async () => {
    const parsed = await read();

    expect(parsed.manifest).to.deep.include({ exportVersion: '68.07', includeDependencies: true });
    expect(exportZipFileName(parsed.manifest.exportedDate)).to.equal('export_20261115T023712Z.zip');
    expect(() =>
      checkExportZip(parsed, {
        targetVersion: '68.07',
        includeDependencies: true,
        assets: [{ apiName: 'demo_ws', type: 'Workspace' }],
      })
    ).to.not.throw();
  });

  it('becomes a bundle of what the workspace created, models first, needing nothing from the target', async () => {
    const bundle = bundleFromExportZip(await read());
    const ordered = importOrder(bundle.assets);

    expect(ordered.map((a) => `${a.type} ${a.name}`)).to.deep.equal([
      'SemanticModel New_Semantic_Model_816',
      'Visualization demo_Viz',
      'Visualization demo_Viz2',
      'Visualization demo_Viz3',
      'Dashboard demo_Dash',
      'Dashboard Export_Dashboard',
      'Dashboard Export_Dash',
    ]);
    expect(externalDependencies(bundle.assets)).to.deep.equal([]);
  });

  it('remaps to target ids by name: the payloads carry no source ids', async () => {
    const assets = importOrder(bundleFromExportZip(await read()).assets);
    const ids = new Map([
      ['SemanticModel:new_semantic_model_816', '2SMtgt'],
      ['Visualization:demo_viz', '1AKa'],
      ['Visualization:demo_viz2', '1AKb'],
    ]);
    const workspace = { id: '1Dytgt', name: 'Tgt_WS' };
    const body = (name: string): any => remap(assets.find((a) => a.name === name)!, ids, workspace); // eslint-disable-line @typescript-eslint/no-explicit-any

    expect(body('New_Semantic_Model_816').workspaceId).to.equal('1Dytgt');
    expect(body('demo_Viz').workspace).to.deep.equal(workspace);
    expect(body('demo_Viz').dataSource).to.deep.include({ name: 'New_Semantic_Model_816', id: '2SMtgt' });
    expect(body('demo_Dash').workspaceIdOrApiName).to.equal('Tgt_WS');
    expect(body('demo_Dash').widgets.visualization_1.source).to.deep.equal({ name: 'demo_Viz', id: '1AKa' });
    expect(body('demo_Dash').widgets.visualization_2.source).to.deep.equal({ name: 'demo_Viz2', id: '1AKb' });
  });
});

describe('bundleFromExportZip: Data Apps', () => {
  it('reads a Data App with its semantic model dependencies and no source workspace', async () => {
    const payload = { name: 'App', label: 'App', packs: [], files: { 'src/main.tsx': 'x' } };
    const bytes = await buildServerZip([
      {
        type: 'DataApp',
        apiName: 'App',
        deps: [
          ['SemanticModel', 'Sales_SDM'],
          ['Workspace', 'WS'],
        ],
        payload,
      },
    ]);
    const bundle = bundleFromExportZip(await readExportZip(bytes));

    expect(bundle.assets).to.deep.equal([
      {
        type: 'DataApp',
        name: 'App',
        label: 'App label',
        dependencies: [{ type: 'SemanticModel', name: 'Sales_SDM' }],
        definition: payload,
      },
    ]);
  });
});

describe('bundleFromExportZip: what the workspace references', () => {
  const read = async (assets: ZipAssetSpec[]): Promise<ReturnType<typeof bundleFromExportZip>> =>
    bundleFromExportZip(await readExportZip(await buildServerZip(assets)));
  const dash: ZipAssetSpec = {
    type: 'Dashboard',
    apiName: 'Dash',
    deps: [['Visualization', 'Shared_Viz']],
  };

  it("collects the workspace's Referenced dependencies, in order, and not the Created ones", async () => {
    const bundle = await read([
      {
        type: 'Workspace',
        apiName: 'WS',
        deps: [
          ['Dashboard', 'Blank_Dashboard', 'Referenced'],
          ['Visualization', 'Shared_Viz', 'Referenced'],
          ['Dashboard', 'Dash', 'Created'],
        ],
      },
      dash,
    ]);

    expect(bundle.workspace?.referenced).to.deep.equal([
      { type: 'Dashboard', name: 'Blank_Dashboard' },
      { type: 'Visualization', name: 'Shared_Viz' },
    ]);
    expect(bundle.assets.map((a) => a.name)).to.deep.equal(['Dash']);
  });

  it('leaves out repeats, assets that are also in the file, and types import can not add', async () => {
    const bundle = await read([
      {
        type: 'Workspace',
        apiName: 'WS',
        deps: [
          ['Visualization', 'Shared_Viz', 'Referenced'],
          ['Visualization', 'shared_viz', 'Referenced'],
          ['Dashboard', 'dash', 'Referenced'],
          ['Workspace', 'Other_WS', 'Referenced'],
        ],
      },
      dash,
    ]);

    expect(bundle.workspace?.referenced).to.deep.equal([{ type: 'Visualization', name: 'Shared_Viz' }]);
  });

  it('has no field when the workspace references nothing', async () => {
    const bundle = await read([{ type: 'Workspace', apiName: 'WS', deps: [['Dashboard', 'Dash', 'Created']] }, dash]);

    expect(bundle.workspace).to.deep.equal({ name: 'WS', label: 'WS label' });
  });

  it("doesn't take another asset's Referenced dependency for the workspace's", async () => {
    const bundle = await read([
      { type: 'Workspace', apiName: 'WS', deps: [['Dashboard', 'Dash', 'Created']] },
      { ...dash, deps: [['Visualization', 'Shared_Viz', 'Referenced']] },
    ]);

    expect(bundle.workspace?.referenced).to.equal(undefined);
  });
});

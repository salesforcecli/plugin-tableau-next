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

import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http';
import { AddressInfo } from 'node:net';
import { expect } from 'chai';
import sinon from 'sinon';
import { AuthInfo, Connection } from '@salesforce/core';
import { readExportZip } from '../../src/shared/exportZip.js';
import { ExportApiError } from '../../src/shared/metadataExport.js';
import { assertString, describeError, errorCodeOf, isNotFound, TableauClient } from '../../src/shared/tableauClient.js';
import { buildServerZip } from './zipFixture.js';

describe('TableauClient.exportMetadata', () => {
  let request: sinon.SinonStub;
  let client: TableauClient;

  beforeEach(() => {
    request = sinon.stub();
    client = new TableauClient(
      { request, instanceUrl: 'https://src', getApiVersion: () => '62.0' } as unknown as Connection,
      () => {}
    );
  });

  const body = { targetVersion: '68.00', assets: [{ apiName: 'Dash', type: 'Dashboard' as const }] };
  /** Every byte value, as a zip may hold any of them. */
  const bytes = Buffer.concat([
    Buffer.from([0x50, 0x4b, 0x03, 0x04]),
    Buffer.from(Array.from({ length: 256 }, (_, i) => i)),
  ]);

  it('posts the request to the export API at the source org REST version, reading the body as latin1', async () => {
    request.resolves(bytes.toString('latin1'));

    await client.exportMetadata(body, { major: 68, patch: 7 });
    expect(request.firstCall.args).to.deep.equal([
      {
        method: 'POST',
        url: '/services/data/v68.0/app-assets/action/metadata-export',
        body: JSON.stringify(body),
        headers: { 'Content-Type': 'application/json', Accept: 'application/zip, application/json' },
      },
      { encoding: 'latin1' },
    ]);
  });

  it('returns the zip bytes unchanged, including bytes above 0x7f', async () => {
    request.resolves(bytes.toString('latin1'));

    const zip = await client.exportMetadata(body, { major: 68, patch: 0 });
    expect(Buffer.isBuffer(zip)).to.be.true;
    expect(zip.equals(bytes)).to.be.true;
  });

  it('rejects a body that is not a zip (parsed JSON) with UNEXPECTED_RESPONSE', async () => {
    request.resolves({ exportVersion: '68.00', assets: [] });

    try {
      await client.exportMetadata(body, { major: 68, patch: 0 });
      expect.fail('expected ExportApiError');
    } catch (e) {
      expect(e).to.be.instanceOf(ExportApiError);
      expect((e as ExportApiError).errorCode).to.equal('UNEXPECTED_RESPONSE');
      expect((e as ExportApiError).message).to.equal('The export API did not return a zip file.');
    }
  });

  it('rejects with the server code and the decoded message', async () => {
    const cause = Object.assign(new Error('The dashboard &#39;Dash&#39; doesn&#39;t exist.'), {
      errorCode: 'RESOURCE_NOT_FOUND',
    });
    request.rejects(cause);

    try {
      await client.exportMetadata({ assets: [{ apiName: 'Dash', type: 'Dashboard' }] }, { major: 68, patch: 0 });
      expect.fail('expected ExportApiError');
    } catch (e) {
      expect(e).to.be.instanceOf(ExportApiError);
      expect((e as ExportApiError).errorCode).to.equal('RESOURCE_NOT_FOUND');
      expect((e as ExportApiError).message).to.equal("The dashboard 'Dash' doesn't exist.");
      expect((e as ExportApiError).cause).to.equal(cause);
    }
  });

  it('re-decodes a UTF-8 error message that was read as latin1', async () => {
    const utf8 = "Le tableau de bord 'Ventes_é' n'existe pas — 売上.";
    request.rejects(
      Object.assign(new Error(Buffer.from(utf8, 'utf8').toString('latin1')), { errorCode: 'RESOURCE_NOT_FOUND' })
    );

    try {
      await client.exportMetadata(body, { major: 68, patch: 0 });
      expect.fail('expected ExportApiError');
    } catch (e) {
      expect((e as ExportApiError).message).to.equal(utf8);
    }
  });

  it('keeps an error message that was not read as latin1, such as a failed session refresh', async () => {
    for (const message of ["Échec de l'actualisation — 売上", 'Café expired', 'socket hang up']) {
      request.rejects(Object.assign(new Error(message), { errorCode: 'INVALID_SESSION_ID' }));
      try {
        // eslint-disable-next-line no-await-in-loop
        await client.exportMetadata(body, { major: 68, patch: 0 });
        expect.fail('expected ExportApiError');
      } catch (e) {
        // "Café" is latin1 but not a UTF-8 byte sequence, so it isn't re-decoded either.
        expect((e as ExportApiError).message, message).to.equal(message);
      }
    }
  });
});

/*
 * The latin1 read depends on @salesforce/core and jsforce passing `encoding` down to the body read, and on
 * jsforce leaving an application/zip body as text. A stubbed connection can't show that, so this goes through
 * a real Connection to a local HTTP server.
 */
describe('TableauClient.exportMetadata over a real connection', () => {
  let server: Server;
  let respond: (req: IncomingMessage, res: ServerResponse) => void;
  let client: TableauClient;

  before(async () => {
    server = createServer((req, res) => respond(req, res));
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const instanceUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const connection = new Connection({
      authInfo: { getUsername: () => 'me@src.org' } as unknown as AuthInfo,
      connectionOptions: { instanceUrl, accessToken: '00Dxx!token', version: '68.0' },
    });
    await connection.init();
    client = new TableauClient(connection, () => {});
  });

  after(async () => {
    await new Promise((done) => server.close(done));
  });

  const body = { targetVersion: '68.00', assets: [{ apiName: 'Ventes_SDM', type: 'SemanticModel' as const }] };

  it('returns the bytes of an application/zip body unchanged', async () => {
    const zip = await buildServerZip([{ type: 'SemanticModel', apiName: 'Ventes_SDM', label: 'Ventes é — 売上' }]);
    // A deflated zip with UTF-8 text holds bytes above 0x7f, which a UTF-8 read would corrupt.
    expect(zip.some((b) => b > 0x7f)).to.be.true;
    let path: string | undefined;
    respond = (req, res): void => {
      path = req.url;
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Disposition': 'attachment; filename="export_20261008T221500Z.zip"',
      });
      res.end(zip);
    };

    const bytes = await client.exportMetadata(body, { major: 68, patch: 0 });

    expect(path).to.equal('/services/data/v68.0/app-assets/action/metadata-export');
    expect(bytes.equals(zip)).to.be.true;
    const read = await readExportZip(bytes);
    expect(read.entries[0].metadata.label).to.equal('Ventes é — 売上');
  });

  it('turns a JSON error body into an ExportApiError with its UTF-8 message intact', async () => {
    respond = (req, res): void => {
      res.writeHead(404, { 'Content-Type': 'application/json;charset=UTF-8' });
      res.end(
        JSON.stringify([
          {
            errorCode: 'RESOURCE_NOT_FOUND',
            message: "Error Code: RESOURCE_NOT_FOUND\nMessage: Le modèle 'Ventes_SDM' n'existe pas — 売上.",
          },
        ])
      );
    };

    try {
      await client.exportMetadata(body, { major: 68, patch: 0 });
      expect.fail('expected ExportApiError');
    } catch (e) {
      expect(e).to.be.instanceOf(ExportApiError);
      expect((e as ExportApiError).errorCode).to.equal('RESOURCE_NOT_FOUND');
      expect((e as ExportApiError).message).to.equal("Le modèle 'Ventes_SDM' n'existe pas — 売上.");
    }
  });

  it('rejects a 200 JSON body with UNEXPECTED_RESPONSE', async () => {
    respond = (req, res): void => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ exportVersion: '68.00', assets: [] }));
    };

    try {
      await client.exportMetadata(body, { major: 68, patch: 0 });
      expect.fail('expected ExportApiError');
    } catch (e) {
      expect((e as ExportApiError).errorCode).to.equal('UNEXPECTED_RESPONSE');
    }
  });
});

const notFound = (): Error => Object.assign(new Error('gone'), { errorCode: 'RESOURCE_NOT_FOUND' });
const semanticNotFound = (): Error =>
  Object.assign(new Error('Semantic object not found'), {
    errorCode: 'Error',
    data: { output: { errorName: 'SEMANTIC_ENTITY_NOT_EXIST', errorCategory: 'ENTITY_NOT_FOUND' } },
  });
const denied = (): Error => Object.assign(new Error('nope'), { errorCode: 'INSUFFICIENT_ACCESS', statusCode: 403 });
const JSON_HEADERS = { 'Content-Type': 'application/json' };

describe('TableauClient requests', () => {
  let request: sinon.SinonStub;
  let client: TableauClient;
  let debug: sinon.SinonStub;
  let authFields: { orgId?: string };
  let username: string | undefined;

  beforeEach(() => {
    request = sinon.stub();
    debug = sinon.stub();
    authFields = { orgId: '00Dabc' };
    username = 'me@example.com';
    client = new TableauClient(
      {
        request,
        instanceUrl: 'https://tgt',
        getApiVersion: () => '62.0',
        getAuthInfoFields: () => authFields,
        getUsername: () => username,
      } as unknown as Connection,
      debug
    );
  });

  describe('identity', () => {
    it('exposes org id, instance url and username', () => {
      expect(client.orgId).to.equal('00Dabc');
      expect(client.instanceUrl).to.equal('https://tgt');
      expect(client.username).to.equal('me@example.com');
    });

    it('falls back to the org id, or an empty string, when there is no username or org id', () => {
      username = undefined;
      expect(client.username).to.equal('00Dabc');
      authFields = {};
      expect(client.orgId).to.equal('');
      expect(client.username).to.equal('');
    });
  });

  describe('getAnalyticsVersion', () => {
    it('reads the core build from an absolute /releaseVersion.jsp URL', async () => {
      request.resolves('<html>ReleaseName=264.7.3</html>');

      expect(await client.getAnalyticsVersion()).to.deep.equal({ major: 68, patch: 7 });
      expect(request.firstCall.args).to.have.length(1);
      expect(request.firstCall.args[0]).to.deep.equal({ method: 'GET', url: 'https://tgt/releaseVersion.jsp' });
    });

    it('reads a dev workspace that shows only the release as patch 0', async () => {
      request.resolves('ReleaseName=264');
      expect(await client.getAnalyticsVersion()).to.deep.equal({ major: 68, patch: 0 });
    });

    it('fails with UnknownReleaseVersionError when the page does not parse', async () => {
      request.resolves('<html>login</html>');
      try {
        await client.getAnalyticsVersion();
        expect.fail('expected an error');
      } catch (e) {
        expect((e as Error).name).to.equal('UnknownReleaseVersionError');
      }
    });
  });

  describe('assets', () => {
    it('getAsset pins to the version: REST version of the release and minorVersion of the patch', async () => {
      request.resolves({ id: '1' });

      await client.getAsset('Dashboard', 'My Dash/1', { major: 68, patch: 7 });

      expect(request.firstCall.args[0]).to.equal(
        '/services/data/v68.0/tableau/dashboards/My%20Dash%2F1?minorVersion=7'
      );
    });

    it('getAsset without a version uses the connection version and no query', async () => {
      request.resolves({ id: '1' });

      await client.getAsset('Visualization', 'Viz');

      expect(request.firstCall.args[0]).to.equal('/services/data/v62.0/tableau/visualizations/Viz');
    });

    it('findAsset returns the asset', async () => {
      request.resolves({ id: '1AK' });
      expect(await client.findAsset('Visualization', 'Viz')).to.deep.equal({ id: '1AK' });
    });

    it('findAsset returns undefined for not found, and rethrows anything else', async () => {
      request.onFirstCall().rejects(notFound());
      expect(await client.findAsset('Visualization', 'Viz')).to.equal(undefined);

      const err = denied();
      request.onSecondCall().rejects(err);
      try {
        await client.findAsset('Visualization', 'Viz');
        expect.fail('expected the error');
      } catch (e) {
        expect(e).to.equal(err);
      }
    });

    it('createAsset POSTs the JSON body to the plural path with minorVersion', async () => {
      request.resolves({ id: 'NEW' });
      const body = { name: 'Viz' };

      expect(await client.createAsset('Visualization', body, { major: 68, patch: 3 })).to.deep.equal({ id: 'NEW' });
      expect(request.firstCall.args).to.have.length(1);
      expect(request.firstCall.args[0]).to.deep.equal({
        method: 'POST',
        url: '/services/data/v68.0/tableau/visualizations?minorVersion=3',
        body: JSON.stringify(body),
        headers: JSON_HEADERS,
      });
    });

    it('updateAsset PATCHes the asset by encoded API name at the pinned version', async () => {
      request.resolves({ id: 'UPD' });
      const body = { name: 'A B' };

      await client.updateAsset('Dashboard', 'A B', body, { major: 68, patch: 5 });

      expect(request.firstCall.args[0]).to.deep.equal({
        method: 'PATCH',
        url: '/services/data/v68.0/tableau/dashboards/A%20B?minorVersion=5',
        body: JSON.stringify(body),
        headers: JSON_HEADERS,
      });
    });
  });

  describe('workspaces', () => {
    it('findWorkspace encodes the name and uses the connection version', async () => {
      request.resolves({ id: '1Dy' });

      expect(await client.findWorkspace('My WS')).to.deep.equal({ id: '1Dy' });
      expect(request.firstCall.args[0]).to.equal('/services/data/v62.0/tableau/workspaces/My%20WS');
    });

    it('findWorkspace returns undefined for not found and rethrows other errors', async () => {
      request.onFirstCall().rejects(notFound());
      expect(await client.findWorkspace('x')).to.equal(undefined);

      request.onSecondCall().rejects(denied());
      try {
        await client.findWorkspace('x');
        expect.fail('expected the error');
      } catch (e) {
        expect((e as { errorCode: string }).errorCode).to.equal('INSUFFICIENT_ACCESS');
      }
    });

    it('getCreatedAssetIds keeps only the ids of Created assets', async () => {
      request.resolves({
        workspaceAssets: [
          { assetId: '1AK1', assetUsageType: 'Created' },
          { assetId: '1AK2', assetUsageType: 'Referenced' },
          { assetUsageType: 'Created' },
          { assetId: 42, assetUsageType: 'Created' },
          { assetId: '0FK3', assetUsageType: 'Created' },
        ],
      });

      const ids = await client.getCreatedAssetIds('My WS');

      expect([...ids]).to.deep.equal(['1AK1', '0FK3']);
      expect(request.firstCall.args[0]).to.equal('/services/data/v62.0/tableau/workspaces/My%20WS/assets');
    });

    it('getCreatedAssetIds returns an empty set when the page has no assets', async () => {
      request.resolves({});
      expect((await client.getCreatedAssetIds('WS')).size).to.equal(0);
    });

    it('getWorkspaceAssets returns every asset with its usage type', async () => {
      request.resolves({
        workspaceAssets: [
          { assetId: '1AK1', assetUsageType: 'Created' },
          { assetId: '1AK2', assetUsageType: 'Referenced' },
          { assetUsageType: 'Created' },
        ],
      });

      const assets = await client.getWorkspaceAssets('My WS');

      expect([...assets]).to.deep.equal([
        ['1AK1', 'Created'],
        ['1AK2', 'Referenced'],
      ]);
      expect(request.callCount).to.equal(1);
    });

    it('addReferencedAsset posts the asset as Referenced, without a minorVersion', async () => {
      request.resolves({});

      await client.addReferencedAsset('My WS', 'Dashboard', '0FKabc');
      await client.addReferencedAsset('My WS', 'Visualization', '1AKabc');
      await client.addReferencedAsset('My WS', 'SemanticModel', '2SMabc');

      expect(request.firstCall.args[0]).to.deep.equal({
        method: 'POST',
        url: '/services/data/v62.0/tableau/workspaces/My%20WS/assets',
        body: JSON.stringify({ assetId: '0FKabc', assetType: 'AnalyticsDashboard', assetUsageType: 'Referenced' }),
        headers: { 'Content-Type': 'application/json' },
      });
      expect(JSON.parse(request.secondCall.args[0].body as string).assetType).to.equal('AnalyticsVisualization');
      expect(JSON.parse(request.thirdCall.args[0].body as string).assetType).to.equal('SemanticModel');
    });
  });

  describe('semantic models', () => {
    it('findSemanticModel encodes the name and treats both not-found variants as undefined', async () => {
      request.onFirstCall().resolves({ id: '2SM' });
      expect(await client.findSemanticModel('Sales SDM')).to.deep.equal({ id: '2SM' });
      expect(request.firstCall.args[0]).to.equal('/services/data/v62.0/ssot/semantic/models/Sales%20SDM');

      request.onSecondCall().rejects(semanticNotFound());
      expect(await client.findSemanticModel('x')).to.equal(undefined);
      request.onThirdCall().rejects(notFound());
      expect(await client.findSemanticModel('x')).to.equal(undefined);
    });

    it('findSemanticModel rethrows other errors', async () => {
      request.rejects(denied());
      try {
        await client.findSemanticModel('x');
        expect.fail('expected the error');
      } catch (e) {
        expect((e as { statusCode: number }).statusCode).to.equal(403);
      }
    });

    it('createSemanticModel POSTs with the unmapped/external flags, pinned when a version is given', async () => {
      request.resolves({ id: '2SMnew' });
      const body = { apiName: 'M' };

      await client.createSemanticModel(body, { major: 68, patch: 1 });
      await client.createSemanticModel(body);

      expect(request.firstCall.args[0]).to.deep.equal({
        method: 'POST',
        url: '/services/data/v68.0/ssot/semantic/models?allowUnmapped=true&allowExternalDefinitions=true',
        body: JSON.stringify(body),
        headers: JSON_HEADERS,
      });
      expect(request.secondCall.args[0].url).to.equal(
        '/services/data/v62.0/ssot/semantic/models?allowUnmapped=true&allowExternalDefinitions=true'
      );
    });

    it('writes a semantic model with allowUnmapped=false when the body says false, and true otherwise', async () => {
      request.resolves({ id: '2SM' });

      await client.createSemanticModel({ apiName: 'M', allowUnmapped: false });
      await client.updateSemanticModel('M', { apiName: 'M', allowUnmapped: false });
      await client.createSemanticModel({ apiName: 'M', allowUnmapped: true });
      await client.updateSemanticModel('M', { apiName: 'M' });

      const urls = request.args.map((a) => a[0].url as string);
      expect(urls[0]).to.equal(
        '/services/data/v62.0/ssot/semantic/models?allowUnmapped=false&allowExternalDefinitions=true'
      );
      expect(urls[1]).to.equal(
        '/services/data/v62.0/ssot/semantic/models/M?allowUnmapped=false&allowExternalDefinitions=true'
      );
      expect(urls[2]).to.contain('allowUnmapped=true&');
      expect(urls[3]).to.contain('allowUnmapped=true&');
    });

    it('updateSemanticModel PUTs the full body to the encoded model with the flags', async () => {
      request.resolves({ id: '2SMupd' });
      const body = { apiName: 'M 1' };

      await client.updateSemanticModel('M 1', body, { major: 68, patch: 1 });
      await client.updateSemanticModel('M 1', body);

      expect(request.firstCall.args[0]).to.deep.equal({
        method: 'PUT',
        url: '/services/data/v68.0/ssot/semantic/models/M%201?allowUnmapped=true&allowExternalDefinitions=true',
        body: JSON.stringify(body),
        headers: JSON_HEADERS,
      });
      expect(request.secondCall.args[0].url).to.equal(
        '/services/data/v62.0/ssot/semantic/models/M%201?allowUnmapped=true&allowExternalDefinitions=true'
      );
    });
  });

  describe('Data 360', () => {
    it('findDataSpace encodes the name; not found is undefined, other errors are rethrown', async () => {
      request.onFirstCall().resolves({ name: 'ds', prefix: 'p' });
      expect(await client.findDataSpace('my ds')).to.deep.equal({ name: 'ds', prefix: 'p' });
      expect(request.firstCall.args[0]).to.equal('/services/data/v62.0/ssot/data-spaces/my%20ds');

      request.onSecondCall().rejects(notFound());
      expect(await client.findDataSpace('x')).to.equal(undefined);

      request.onThirdCall().rejects(denied());
      try {
        await client.findDataSpace('x');
        expect.fail('expected the error');
      } catch (e) {
        expect((e as { errorCode: string }).errorCode).to.equal('INSUFFICIENT_ACCESS');
      }
    });

    it('findDataObject uses the path of each table type', async () => {
      request.resolves({});

      await client.findDataObject('Dlo', 'a__dll');
      await client.findDataObject('Dmo', 'b__dlm');
      await client.findDataObject('Cio', 'c__cio');

      expect(request.args.map((a) => a[0])).to.deep.equal([
        '/services/data/v62.0/ssot/data-lake-objects/a__dll',
        '/services/data/v62.0/ssot/data-model-objects/b__dlm',
        '/services/data/v62.0/ssot/calculated-insights/c__cio',
      ]);
    });

    it('findDataObject returns undefined for ITEM_NOT_FOUND, and for INVALID_INPUT only on a DLO', async () => {
      const itemNotFound = Object.assign(new Error('x'), { errorCode: 'ITEM_NOT_FOUND' });
      const invalid = Object.assign(new Error('bad'), { errorCode: 'INVALID_INPUT' });
      request.onCall(0).rejects(itemNotFound);
      request.onCall(1).rejects(invalid);
      request.onCall(2).rejects(invalid);

      expect(await client.findDataObject('Dmo', 'x')).to.equal(undefined);
      expect(await client.findDataObject('Dlo', 'x')).to.equal(undefined);
      try {
        await client.findDataObject('Dmo', 'x');
        expect.fail('expected the error');
      } catch (e) {
        expect(e).to.equal(invalid);
      }
    });

    it('findDataObject rethrows other errors', async () => {
      const err = denied();
      request.rejects(err);
      try {
        await client.findDataObject('Dlo', 'x');
        expect.fail('expected the error');
      } catch (e) {
        expect(e).to.equal(err);
      }
    });
  });

  describe('debug log', () => {
    it('logs method, path without the instance URL, size and outcome', async () => {
      request.resolves({});
      await client.createAsset('Dashboard', { a: 1 }, { major: 68, patch: 0 });
      await client.getAnalyticsVersion().catch(() => undefined);

      expect(debug.firstCall.args[0]).to.match(
        /^POST \/services\/data\/v68\.0\/tableau\/dashboards\?minorVersion=0: ok in \d+ ms, sent 7 bytes$/
      );
      expect(debug.secondCall.args[0]).to.match(/^GET \/releaseVersion\.jsp: ok in \d+ ms$/);
    });

    it('logs a failure and rethrows it', async () => {
      request.rejects(denied());
      await client.getAsset('Dashboard', 'D').catch(() => undefined);

      expect(debug.firstCall.args[0]).to.match(
        /^GET \/services\/data\/v62\.0\/tableau\/dashboards\/D: failed in \d+ ms: INSUFFICIENT_ACCESS 403: nope$/
      );
    });
  });
});

describe('error helpers', () => {
  it('isNotFound recognises 404 and the not-found codes, and nothing else', () => {
    expect(isNotFound({ statusCode: 404 })).to.be.true;
    expect(isNotFound(notFound())).to.be.true;
    expect(isNotFound(semanticNotFound())).to.be.true;
    expect(isNotFound(denied())).to.be.false;
    expect(isNotFound(undefined)).to.be.false;
  });

  it('describeError gives code, status and a one-line decoded message', () => {
    expect(
      describeError(Object.assign(new Error('it doesn&#39;t\n  work'), { errorCode: 'X', statusCode: 500 }))
    ).to.equal("X 500: it doesn't work");
    expect(describeError(new Error('plain'))).to.equal('Error: plain');
    expect(describeError({})).to.equal('unknown error');
    expect(describeError('boom')).to.equal('boom');
    expect(describeError(null)).to.equal('null');
    expect(describeError({ message: 'x'.repeat(400) })).to.have.length(300);
  });

  it('errorCodeOf returns a string code only', () => {
    expect(errorCodeOf({ errorCode: 'ABC' })).to.equal('ABC');
    expect(errorCodeOf({ errorCode: 5 })).to.equal(undefined);
    expect(errorCodeOf(null)).to.equal(undefined);
    expect(errorCodeOf('ABC')).to.equal(undefined);
  });

  it('assertString returns a non-empty string and throws UnexpectedResponse otherwise', () => {
    expect(assertString('ok', 'id')).to.equal('ok');
    for (const bad of ['', 5, undefined]) {
      try {
        assertString(bad, 'id');
        expect.fail('expected an error');
      } catch (e) {
        expect((e as Error).name).to.equal('UnexpectedResponseError');
        expect((e as Error).message).to.include('id');
      }
    }
  });
});

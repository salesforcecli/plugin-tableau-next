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
import { SfError } from '@salesforce/core';
import {
  assertApiName,
  checkExportZip,
  ExportApiError,
  exportError,
  ExportRequest,
  withoutSourceFields,
} from '../../src/shared/metadataExport.js';
import { ExportZip, readExportZip } from '../../src/shared/exportZip.js';
import { buildServerZip, ZipAssetSpec, ZipOptions } from './zipFixture.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
const fixture = (name: string): any =>
  JSON.parse(readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8'));

describe('metadataExport', () => {
  describe('exportError', () => {
    const mapped = (errorCode: string | undefined, message: string): SfError =>
      exportError(new ExportApiError(errorCode, message), 'me@src.org') as SfError;

    for (const [what, code, message, name] of [
      ['a closed gate', 'RESOURCE_NOT_FOUND', 'Not found', 'ExportApiUnavailableError'],
      [
        'an org without the endpoint',
        'NOT_FOUND',
        'The requested resource does not exist',
        'ExportApiUnavailableError',
      ],
      [
        'an unsupported type',
        'INVALID_INPUT',
        "Exporting assets of type 'visualization' isn't supported.",
        'ExportTypeUnsupportedError',
      ],
      [
        'a missing asset',
        'RESOURCE_NOT_FOUND',
        "The dashboard 'Dash' doesn't exist or you don't have access to it.",
        'AssetNotFoundError',
      ],
      ['no permission', 'ACCESS_DENIED', "You don't have permission to export visualizations.", 'AccessDeniedError'],
      [
        'a partly visible model',
        'PARTIAL_SEMANTIC_MODEL',
        "You can only see part of semantic model 'S1'.",
        'PartialSemanticModelError',
      ],
      [
        'a version the asset cannot go to',
        'VERSION_NOT_SUPPORTED',
        "Dashboard 'Dash' can't be exported at version 67.00.",
        'VersionNotSupportedError',
      ],
      ['a bad request', 'INVALID_INPUT', "'a__b' isn't a valid API name.", 'ExportFailedError'],
      ['a server error', 'INTERNAL_ERROR', "Couldn't export dashboard 'Dash'.", 'ExportFailedError'],
    ] as const) {
      it(`maps ${what} to ${name}, with a next step`, () => {
        const error = mapped(code, message);
        expect(error).to.be.instanceOf(SfError);
        expect(error.name).to.equal(name);
        expect(error.actions).to.have.length(1);
      });
    }

    it('tells a closed gate from a missing asset by the message', () => {
      expect(mapped('RESOURCE_NOT_FOUND', 'Not found').message).to.equal(
        "Source org me@src.org doesn't support Tableau Next export yet."
      );
      const missing = mapped(
        'RESOURCE_NOT_FOUND',
        "The dashboard 'Dash' doesn't exist or you don't have access to it."
      );
      expect(missing.message).to.equal("The dashboard 'Dash' doesn't exist or you don't have access to it.");
    });

    it('names the type the org cannot export yet, from the label the server sends', () => {
      // AppAssetMetadataExportServiceImpl formats the message with ExportedAssetType.getLabel().
      const error = mapped('INVALID_INPUT', "Exporting assets of type 'semantic model' isn't supported.");
      expect(error.message).to.equal("Source org me@src.org can't export SemanticModel assets yet.");
      expect(error.actions?.[0]).to.include('If you asked for SemanticModel assets');
      expect(mapped('INVALID_INPUT', "Exporting assets of type 'SemanticModel' isn't supported.").message).to.equal(
        "Source org me@src.org can't export SemanticModel assets yet."
      );
    });

    it('names a Data App by its label', () => {
      const error = mapped('INVALID_INPUT', "Exporting assets of type 'data app' isn't supported.");
      expect(error.message).to.equal("Source org me@src.org can't export DataApp assets yet.");
    });

    for (const message of [
      'Specify targetVersion as <API version>.<two-digit patch>, for example 68.07.',
      "targetVersion 68.09 is newer than this org's version 68.07.",
    ]) {
      it(`says the org rejected its own version: ${message}`, () => {
        const error = mapped('INVALID_INPUT', message);
        expect(error.name).to.equal('ExportFailedError');
        expect(error.message).to.equal(
          `The export API of source org me@src.org didn't accept the org's own version: ${message}`
        );
        expect(error.actions?.[0]).to.include('--api-version or --target-version');
      });
    }

    it('blames the requested version, not the org, when it is below the org own version', () => {
      const message = 'Specify targetVersion as <API version>.<two-digit patch>, for example 68.07.';
      const error = exportError(new ExportApiError('INVALID_INPUT', message), 'me@src.org', '60.00') as SfError;
      expect(error.name).to.equal('VersionNotSupportedError');
      expect(error.message).to.equal(
        `The export API of source org me@src.org doesn't support the target version 60.00: ${message}`
      );
      expect(error.actions?.[0]).to.include('--target-version');
      expect(error.actions?.join(' ')).to.not.include('lower release');
    });

    it('keeps the code and message of anything else', () => {
      expect(mapped('INTERNAL_ERROR', "Couldn't export dashboard 'Dash'.").message).to.equal(
        "Export from source org me@src.org failed: INTERNAL_ERROR: Couldn't export dashboard 'Dash'."
      );
    });

    it('decodes an HTML-encoded message before matching it', () => {
      const error = ExportApiError.from(
        Object.assign(new Error('Exporting assets of type &#39;visualization&#39; isn&#39;t supported.'), {
          errorCode: 'INVALID_INPUT',
        })
      );
      expect(error.message).to.equal("Exporting assets of type 'visualization' isn't supported.");
      expect((exportError(error, 'org') as SfError).name).to.equal('ExportTypeUnsupportedError');
    });

    it('drops the "Error Code: …\\nMessage:" prefix the server puts on service errors', () => {
      const error = ExportApiError.from(
        Object.assign(
          new Error("Error Code: INVALID_INPUT\nMessage: Exporting assets of type 'workspace' isn't supported."),
          {
            errorCode: 'INVALID_INPUT',
          }
        )
      );
      expect(error.message).to.equal("Exporting assets of type 'workspace' isn't supported.");
    });

    it('says when the org has no workspace exporter yet, and what to do instead', () => {
      const mappedError = exportError(
        new ExportApiError('INVALID_INPUT', "Exporting assets of type 'workspace' isn't supported."),
        'me@src.org'
      ) as SfError;
      expect(mappedError.name).to.equal('ExportTypeUnsupportedError');
      expect(mappedError.message).to.equal(
        "Source org me@src.org doesn't support workspace export yet. The other asset types can be exported."
      );
      expect(mappedError.actions?.join(' ')).to.include('--dashboard --with-dependencies');
    });

    it('reads the real error out of a body with several, skipping DEBUG_STACK', () => {
      const error = ExportApiError.from(
        Object.assign(new Error('Multiple errors returned.'), {
          errorCode: 'MULTIPLE_API_ERRORS',
          data: [
            { errorCode: 'RESOURCE_NOT_FOUND', message: 'Not found' },
            { errorCode: 'DEBUG_STACK', message: 'at ...' },
          ],
        })
      );
      expect(error.errorCode).to.equal('RESOURCE_NOT_FOUND');
      expect((exportError(error, 'org') as SfError).name).to.equal('ExportApiUnavailableError');
      const both = ExportApiError.from(
        Object.assign(new Error('Multiple errors returned.'), {
          errorCode: 'MULTIPLE_API_ERRORS',
          data: [
            { errorCode: 'DEBUG_STACK', message: 'at ...' },
            { errorCode: 'ACCESS_DENIED', message: 'Denied' },
          ],
        })
      );
      expect(both.errorCode).to.equal('ACCESS_DENIED');
    });

    it('says when Tableau Next is not enabled in the source org', () => {
      const error = mapped('ACCESS_DENIED', 'Access denied because user does not have orgHasTableauEnabled');
      expect(error.message).to.equal("Tableau Next isn't enabled in source org me@src.org.");
    });

    it('says how many assets the export may hold when it would hold too many', () => {
      const error = mapped(
        'INVALID_INPUT',
        'The export would include more than 200 assets with their dependencies. Export fewer assets.'
      );
      expect(error.name).to.equal('TooManyAssetsError');
      expect(error.message).to.equal('The export would hold more than 200 assets with their dependencies.');
      expect(error.actions).to.have.length(1);
    });

    it('re-decodes a UTF-8 message that was read as latin1', () => {
      const utf8 = "Le tableau de bord 'Ventes_é' n'existe pas — 売上.";
      const asLatin1 = Buffer.from(utf8, 'utf8').toString('latin1');
      const cause = Object.assign(new Error(asLatin1), { errorCode: 'RESOURCE_NOT_FOUND' });
      expect(asLatin1).to.not.equal(utf8);
      expect(ExportApiError.from(cause, true).message).to.equal(utf8);
      expect(ExportApiError.from(cause).message).to.equal(asLatin1);
    });

    it('re-decodes the inner message of a body with several errors', () => {
      const utf8 = 'Zugriff verweigert für Umsätze.';
      const error = ExportApiError.from(
        Object.assign(new Error('Multiple errors returned.'), {
          errorCode: 'MULTIPLE_API_ERRORS',
          data: [
            { errorCode: 'DEBUG_STACK', message: 'at ...' },
            { errorCode: 'ACCESS_DENIED', message: Buffer.from(utf8, 'utf8').toString('latin1') },
          ],
        }),
        true
      );
      expect(error.message).to.equal(utf8);
    });

    it('passes other errors through', () => {
      const other = new Error('socket hang up');
      expect(exportError(other, 'org')).to.equal(other);
    });
  });

  describe('checkExportZip', () => {
    const request: ExportRequest = {
      targetVersion: '68.00',
      assets: [
        { apiName: 'V1', type: 'Visualization' },
        { apiName: 'V2', type: 'Visualization' },
      ],
    };
    const zipOf = async (assets: ZipAssetSpec[], options?: ZipOptions): Promise<ExportZip> =>
      readExportZip(await buildServerZip(assets, options));
    const viz = (apiName: string): ZipAssetSpec => ({ type: 'Visualization', apiName, requested: true });

    it('accepts a zip at the requested version with every requested asset', async () => {
      const zip = await zipOf([viz('V2'), viz('V1'), { type: 'SemanticModel', apiName: 'S1', requested: false }]);
      expect(() => checkExportZip(zip, request)).to.not.throw();
    });

    it('accepts any version when none was requested', async () => {
      const zip = await zipOf([viz('V1'), viz('V2')], { exportVersion: '68.07' });
      expect(() => checkExportZip(zip, { assets: request.assets })).to.not.throw();
    });

    it('rejects a zip at another version', async () => {
      const zip = await zipOf([viz('V1'), viz('V2')], { exportVersion: '68.07' });
      expect(() => checkExportZip(zip, request)).to.throw(
        SfError,
        'Unexpected export API response: exported at 68.07, but 68.00 was requested.'
      );
    });

    it('rejects a zip without a requested asset', async () => {
      const zip = await zipOf([viz('V1')]);
      expect(() => checkExportZip(zip, request)).to.throw(SfError, /Visualization V2 is missing/);
    });

    it('does not take an asset of another type for the requested one', async () => {
      const zip = await zipOf([viz('V1'), { type: 'Dashboard', apiName: 'V2' }]);
      expect(() => checkExportZip(zip, request)).to.throw(SfError, /Visualization V2 is missing/);
    });

    it('matches API names without case, as the org does', async () => {
      const zip = await zipOf([viz('v2'), viz('v1')]);
      expect(() => checkExportZip(zip, request)).to.not.throw();
    });

    it('accepts a workspace export that holds the workspace and its assets', async () => {
      const zip = await zipOf([
        { type: 'Workspace', apiName: 'WS', requested: true },
        { type: 'Dashboard', apiName: 'D1', requested: false },
      ]);
      expect(() =>
        checkExportZip(zip, { targetVersion: '68.00', assets: [{ apiName: 'WS', type: 'Workspace' }] })
      ).to.not.throw();
    });
  });

  describe('withoutSourceFields', () => {
    it('drops the visualization and view ids and the workspace label', () => {
      const body = withoutSourceFields('Visualization', fixture('export-viz.json'));
      expect(body).to.not.have.property('id');
      expect(body.view).to.not.have.property('id');
      expect(body.workspace).to.deep.equal({ id: '1Dyxx0000004C92CAE', name: 'Prod_Workspace_1' });
      expect(body.dataSource.name).to.equal('OpportunityProduct_649');
    });

    it('drops the dashboard, layout, page and widget ids, the date and the workspace', () => {
      const body = withoutSourceFields('Dashboard', fixture('export-dashboard.json'));
      expect(body).to.not.have.any.keys('id', 'lastModifiedDate', 'workspaceIdOrApiName');
      const ids = JSON.stringify([body.layouts, body.widgets]).match(/"id":"0W[dmn]|"id":"0kh/g);
      expect(ids).to.equal(null);
      expect(body.widgets.visualization_1.source.name).to.equal('OpportunityProduct_viz');
    });

    it('does not change its argument', () => {
      const exported = fixture('export-dashboard.json');
      withoutSourceFields('Dashboard', exported);
      expect(exported.id).to.equal('0Trxx0000004C92CAE');
    });
  });

  describe('assertApiName', () => {
    it('accepts API names', () => {
      for (const name of ['Sales_By_Category', 'a', 'A1_b2', 'x'.repeat(80)]) {
        expect(() => assertApiName('Dashboard', name)).to.not.throw();
      }
    });

    it('rejects labels and names the server would refuse', () => {
      for (const name of ['Sales by Category', 'Trailing_', 'a__b', '_a', '1Sales', 'x'.repeat(81)]) {
        expect(() => assertApiName('Dashboard', name), name).to.throw(SfError, /isn't a valid Dashboard API name/);
      }
    });

    it('says to use the API name when given a record id', () => {
      for (const id of ['0FKxx0000004C92CAE', '0FKxx0000004C92', '1Hbxx0000004C92CAE']) {
        expect(() => assertApiName('Visualization', id), id).to.throw(
          SfError,
          new RegExp(`^"${id}" looks like a record id; export takes the Visualization API name\\.$`)
        );
      }
    });
  });
});

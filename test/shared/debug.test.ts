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
import { Connection } from '@salesforce/core';
import { describeDropped, droppedFields } from '../../src/shared/debug.js';
import { describeError, TableauClient } from '../../src/shared/tableauClient.js';

describe('droppedFields', () => {
  it('lists the top-most keys the converted body lacks', () => {
    const output = { id: '1', name: 'A', createdBy: { id: 'u', name: 'U' }, view: { label: 'v', isOriginal: true } };
    const input = { name: 'A', view: { label: 'v' } };
    expect(droppedFields(output, input)).to.deep.equal(['createdBy', 'id', 'view.isOriginal']);
  });

  it('collapses user-chosen map keys and looks inside lists', () => {
    const output = {
      widgets: { chart_1: { id: 'w', type: 'viz' }, chart_2: { type: 'viz' } },
      items: [{ id: 'x', a: 1 }],
    };
    const input = { widgets: { chart_1: { type: 'viz' }, chart_2: { type: 'viz' } }, items: [{ a: 1 }] };
    expect(droppedFields(output, input)).to.deep.equal(['items.id', 'widgets.*.id']);
  });

  it('does not count renamed keys as dropped', () => {
    expect(
      droppedFields(
        { modelFilter: { a: 1 }, id: 1 },
        { semanticModelFilter: { a: 1 } },
        { modelFilter: 'semanticModelFilter' }
      )
    ).to.deep.equal(['id']);
  });
});

describe('describeDropped', () => {
  it('counts ids, audit fields and URLs and lists the rest', () => {
    expect(
      describeDropped(['id', 'fields.*.id', 'dataSource.url', 'semanticDataObjectsUrl', 'view.isOriginal'])
    ).to.equal('dropped 5 field(s): 4 ids, audit fields and URLs, plus view.isOriginal');
    expect(describeDropped([])).to.equal('dropped 0 field(s): 0 ids, audit fields and URLs, plus nothing else');
  });
});

describe('TableauClient debug log', () => {
  const connection = (request: sinon.SinonStub): Connection =>
    ({
      request,
      instanceUrl: 'https://org.example.com',
      getAuthInfoFields: () => ({}),
      getApiVersion: () => '68.0',
    } as unknown as Connection);

  it('logs each call with method, path, size and outcome, but not the body', async () => {
    const lines: string[] = [];
    const client = new TableauClient(connection(sinon.stub().resolves({ jobId: 'J1', status: 'Queued' })), (m) =>
      lines.push(m)
    );

    await client.startMetadataImport(
      Buffer.from('PK-zip-bytes'),
      { targetWorkspaceIdOrApiName: 'Secret_Label', conflictMode: 'CreateOnly', validateOnly: true },
      { major: 68, patch: 17 }
    );

    expect(lines).to.have.length(1);
    expect(lines[0]).to.match(
      /^POST \/services\/data\/v68\.0\/app-assets\/action\/metadata-import: ok in \d+ ms, sent \d+ bytes$/
    );
    expect(lines[0]).to.not.include('Secret_Label');
  });

  it('logs the error code and status of a failed call', async () => {
    const error = Object.assign(new Error('Nope'), { errorCode: 'NOT_FOUND', statusCode: 404 });
    const lines: string[] = [];
    const client = new TableauClient(connection(sinon.stub().rejects(error)), (m) => lines.push(m));

    expect(await client.findWorkspace('WS')).to.be.undefined;
    expect(lines[0]).to.match(/^GET .*\/tableau\/workspaces\/WS: failed in \d+ ms: NOT_FOUND 404: Nope$/);
  });

  it('describes odd rejections', () => {
    expect(describeError(null)).to.equal('null');
    expect(describeError({})).to.equal('unknown error');
    expect(describeError(new Error('Model doesn&#39;t\nexist.'))).to.equal("Error: Model doesn't exist.");
    expect(describeError(new Error('x'.repeat(400)))).to.have.length('Error: '.length + 300);
  });
});

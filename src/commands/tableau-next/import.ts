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
import { SfCommand, Flags } from '@salesforce/sf-plugins-core';
import { Messages } from '@salesforce/core';
import { readBundle } from '../../shared/bundle.js';
import { AssetResult, importBundle } from '../../shared/importer.js';
import { TableauClient } from '../../shared/tableauClient.js';

Messages.importMessagesDirectoryFromMetaUrl(import.meta.url);
const messages = Messages.loadMessages('@salesforce/plugin-tableau-next', 'import');

/** `jobId` is the metadata-import job; read it with GET /app-assets/action/metadata-import/<jobId>. */
export type TableauNextImportResult = { dryRun: boolean; jobId: string; assets: AssetResult[] };

export default class TableauNextImport extends SfCommand<TableauNextImportResult> {
  public static readonly summary = messages.getMessage('summary');
  public static readonly description = messages.getMessage('description');
  public static readonly examples = messages.getMessages('examples');
  public static readonly state = 'beta';

  public static readonly flags = {
    'target-org': Flags.requiredOrg(),
    'api-version': Flags.orgApiVersion({
      summary: messages.getMessage('flags.api-version.summary'),
      description: messages.getMessage('flags.api-version.description'),
    }),
    'destination-workspace': Flags.string({
      required: true,
      summary: messages.getMessage('flags.destination-workspace.summary'),
    }),
    file: Flags.file({
      char: 'f',
      required: true,
      exists: true,
      summary: messages.getMessage('flags.file.summary'),
    }),
    'dry-run': Flags.boolean({ summary: messages.getMessage('flags.dry-run.summary'), default: false }),
    overwrite: Flags.boolean({ summary: messages.getMessage('flags.overwrite.summary'), default: false }),
    'apply-tags': Flags.boolean({ summary: messages.getMessage('flags.apply-tags.summary'), default: false }),
  };

  public async run(): Promise<TableauNextImportResult> {
    const { flags } = await this.parse(TableauNextImport);
    this.log(); // blank line before the first message
    const bundle = await readBundle(flags.file);
    // The zip goes to the server as it is.
    const bytes = await readFile(flags.file);
    const client = new TableauClient(flags['target-org'].getConnection(flags['api-version']));

    let jobId = '';
    this.spinner.start(messages.getMessage('progress.checking'));
    const assets = await importBundle(client, bundle, {
      destinationWorkspace: flags['destination-workspace'],
      dryRun: flags['dry-run'],
      apiVersion: flags['api-version'],
      overwrite: flags.overwrite,
      applyTags: flags['apply-tags'],
      zip: bytes,
      onJob: (id) => {
        jobId = id;
      },
      progress: (message) => {
        this.spinner.status = message;
      },
    });
    this.spinner.stop();

    this.table({
      data: assets.map((a) => ({ Type: a.type, Name: a.name, Action: a.action, Id: a.id ?? '' })),
    });
    this.log(messages.getMessage('info.jobId', [jobId]));
    if (flags['dry-run']) {
      this.log(messages.getMessage('info.dryRun'));
    }
    this.log(); // and after the last
    return { dryRun: flags['dry-run'], jobId, assets };
  }
}

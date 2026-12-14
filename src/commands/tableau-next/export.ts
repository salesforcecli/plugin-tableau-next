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
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { SfCommand, Flags } from '@salesforce/sf-plugins-core';
import { Messages, Org } from '@salesforce/core';
import { AssetType, requiredInTarget } from '../../shared/bundle.js';
import { exportAssets, ExportTarget, uniqueTargets } from '../../shared/exporter.js';
import { ExportAssetType } from '../../shared/metadataExport.js';
import { TableauClient } from '../../shared/tableauClient.js';
import { parseAnalyticsVersion } from '../../shared/version.js';

Messages.importMessagesDirectoryFromMetaUrl(import.meta.url);
const messages = Messages.loadMessages('@salesforce/plugin-tableau-next', 'export');

export type TableauNextExportResult = {
  path: string;
  /** What was asked for, in the order given: the asset flags, or the workspace. */
  requested: Array<{ type: ExportAssetType; name: string }>;
  exportedAtVersion: string;
  /** Everything in the file, in import order: the requested assets (or the workspace's assets) plus anything added by --with-dependencies. */
  assets: Array<{ type: AssetType; name: string }>;
  /** What the target org must already have. */
  dependencies: Array<{ type: string; name: string }>;
};

export default class TableauNextExport extends SfCommand<TableauNextExportResult> {
  public static readonly summary = messages.getMessage('summary');
  public static readonly description = messages.getMessage('description');
  public static readonly examples = messages.getMessages('examples');
  public static readonly state = 'beta';

  // Plain strings rather than Flags.requiredOrg/optionalOrg: those fall back to the configured default
  // org, which would make --target-org always "set" and silently pick the wrong org for either side.
  public static readonly flags = {
    'source-org': Flags.string({
      char: 's',
      required: true,
      summary: messages.getMessage('flags.source-org.summary'),
    }),
    'target-org': Flags.string({
      // -o is still the target org here; it's a string flag only so it doesn't fall back to the default org.
      // eslint-disable-next-line sf-plugin/dash-o
      char: 'o',
      exactlyOne: ['target-org', 'target-version'],
      summary: messages.getMessage('flags.target-org.summary'),
    }),
    'target-version': Flags.string({
      summary: messages.getMessage('flags.target-version.summary'),
    }),
    // Repeatable and combinable: every asset named goes into the one export call and the one file.
    dashboard: Flags.string({
      multiple: true,
      atLeastOne: ['dashboard', 'visualization', 'semantic-model', 'data-app', 'workspace'],
      summary: messages.getMessage('flags.dashboard.summary'),
    }),
    'data-app': Flags.string({
      multiple: true,
      summary: messages.getMessage('flags.data-app.summary'),
    }),
    visualization: Flags.string({
      multiple: true,
      summary: messages.getMessage('flags.visualization.summary'),
    }),
    'semantic-model': Flags.string({
      multiple: true,
      summary: messages.getMessage('flags.semantic-model.summary'),
    }),
    workspace: Flags.string({
      exclusive: ['dashboard', 'visualization', 'semantic-model', 'data-app'],
      summary: messages.getMessage('flags.workspace.summary'),
    }),
    'with-dependencies': Flags.boolean({
      summary: messages.getMessage('flags.with-dependencies.summary'),
    }),
    'api-version': Flags.orgApiVersion({
      summary: messages.getMessage('flags.api-version.summary'),
      description: messages.getMessage('flags.api-version.description'),
    }),
    'output-dir': Flags.directory({
      char: 'd',
      default: '.',
      summary: messages.getMessage('flags.output-dir.summary'),
    }),
  };

  public async run(): Promise<TableauNextExportResult> {
    const { flags } = await this.parse(TableauNextExport);
    this.log(); // blank line before the first message
    const source = new TableauClient(
      (await Org.create({ aliasOrUsername: flags['source-org'] })).getConnection(flags['api-version'])
    );

    const targetVersion = flags['target-org']
      ? await new TableauClient(
          (await Org.create({ aliasOrUsername: flags['target-org'] })).getConnection(flags['api-version'])
        ).getAnalyticsVersion()
      : parseAnalyticsVersion(flags['target-version'] as string);

    const targets: ExportTarget[] = flags.workspace
      ? [{ type: 'Workspace', apiName: flags.workspace }]
      : uniqueTargets([
          ...(flags.dashboard ?? []).map((apiName) => ({ type: 'Dashboard' as const, apiName })),
          ...(flags.visualization ?? []).map((apiName) => ({ type: 'Visualization' as const, apiName })),
          ...(flags['semantic-model'] ?? []).map((apiName) => ({ type: 'SemanticModel' as const, apiName })),
          ...(flags['data-app'] ?? []).map((apiName) => ({ type: 'DataApp' as const, apiName })),
        ]);
    const named = targets.map((t) => `${t.type} ${t.apiName}`).join(', ');

    this.spinner.start(messages.getMessage('progress.reading', [named]));
    const { zip, fileName, bundle, requested } = await exportAssets(source, targets, targetVersion, {
      withDependencies: flags['with-dependencies'],
      apiVersion: flags['api-version'],
    });
    this.spinner.stop();

    const included = bundle.assets.filter((a) => !requested.includes(a));
    const dependencies = requiredInTarget(bundle);
    await mkdir(flags['output-dir'], { recursive: true });
    // The server's zip, unchanged.
    const path = await writeNewFile(flags['output-dir'], fileName, zip);

    this.logSuccess(messages.getMessage('success.exported', [named, bundle.exportedAtVersion, path]));
    if (included.length > 0) {
      this.log(messages.getMessage(flags.workspace ? 'info.workspaceAssets' : 'info.included'));
      included.forEach((a) => this.log(`  - ${a.type} ${a.name}`));
    }
    if (dependencies.length > 0) {
      this.log(messages.getMessage('info.dependencies'));
      dependencies.forEach((d) => this.log(`  - ${d.type} ${d.name}`));
    }
    this.log(); // and after the last
    return {
      path,
      requested: targets.map((t) => ({ type: t.type, name: t.apiName })),
      exportedAtVersion: bundle.exportedAtVersion,
      assets: bundle.assets.map((a) => ({ type: a.type, name: a.name })),
      dependencies,
    };
  }
}

/** How many numbered names to try before giving up. */
const MAX_NAME_ATTEMPTS = 1000;

/**
 * Writes `data` to `dir/fileName`, or to `name-1.zip`, `name-2.zip`... if that file exists. The server's name
 * has only second precision, so two exports into the same directory can get the same one; neither may
 * replace the other. Returns the path written.
 */
async function writeNewFile(dir: string, fileName: string, data: Buffer): Promise<string> {
  const dot = fileName.lastIndexOf('.');
  const [stem, ext] = dot > 0 ? [fileName.slice(0, dot), fileName.slice(dot)] : [fileName, ''];
  for (let n = 0; n < MAX_NAME_ATTEMPTS; n++) {
    const path = resolve(dir, n === 0 ? fileName : `${stem}-${n}${ext}`);
    try {
      // 'wx': fails if the file exists, atomically, so parallel exports can't both take the same name.
      // eslint-disable-next-line no-await-in-loop
      await writeFile(path, data, { flag: 'wx' });
      return path;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw e;
      }
    }
  }
  throw messages.createError('error.NoFreeFileName', [resolve(dir, fileName), MAX_NAME_ATTEMPTS]);
}

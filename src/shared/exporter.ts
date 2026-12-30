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
import { Messages } from '@salesforce/core';
import { createNamedError } from './errors.js';
import { Bundle, BundleAsset, importOrder, requiredInTarget } from './bundle.js';
import { DebugLog, debugLog } from './debug.js';
import { bundleFromExportZip, ExportZip, exportZipFileName, readExportZip } from './exportZip.js';
import {
  ASSET_TYPE,
  assertApiName,
  checkExportZip,
  ExportAssetType,
  exportError,
  ExportRequest,
  MAX_ASSETS_PER_CALL,
  unexpected,
} from './metadataExport.js';
import { TableauClient } from './tableauClient.js';
import {
  AnalyticsVersion,
  apiVersionFor,
  capAnalyticsVersion,
  compareAnalyticsVersions,
  formatAnalyticsVersion,
  minAnalyticsVersion,
  parseApiVersion,
  releaseNameFor,
} from './version.js';

export type ExportResult = {
  /** The zip as the export API returned it; export saves it unchanged. */
  zip: Buffer;
  /** The server's name for the file: export_<yyyyMMdd'T'HHmmss'Z'>.zip. */
  fileName: string;
  /** What the zip holds, as import reads it. */
  bundle: Bundle;
  /** The assets that were asked for, in the order asked; the bundle holds them in import order with the rest. Empty for a workspace. */
  requested: BundleAsset[];
};

/** An asset to export, by type and API name. */
export type ExportTarget = { type: ExportAssetType; apiName: string };

export type ExportOptions = {
  /** Also export what the asset depends on (recursively), into the same file. */
  withDependencies?: boolean;
  /** Include the assets' shares in the file. Only valid when every requested asset is a shareable type. */
  includeShares?: boolean;
  /** `--api-version`: caps both the version read at and the REST version of the export call. */
  apiVersion?: string;
  debug?: DebugLog;
};

const SHAREABLE_TYPES: ReadonlySet<ExportAssetType> = new Set([
  ASSET_TYPE.Workspace,
  ASSET_TYPE.Dashboard,
  ASSET_TYPE.SemanticModel,
  ASSET_TYPE.Visualization,
]);

Messages.importMessagesDirectoryFromMetaUrl(import.meta.url);
const messages = Messages.loadMessages('@salesforce/plugin-tableau-next', 'exporter');

/** The first release (264) with the metadata-export API. */
const FIRST_EXPORT_RELEASE = 68;

/**
 * Exports assets with the server's metadata-export API, at the lower of the source and target versions
 * so the target can accept them. One call, however many assets: the server reads, downgrades and converts
 * each to its create body, and returns one zip that export saves as it is.
 *
 * With `withDependencies`, the server also exports what the asset depends on, recursively: a dashboard's
 * visualizations and the semantic models they use, a model's base models. What it decides to leave out (an
 * asset a workspace only references) must already exist in the target; the workspace's entry in the file lists it,
 * and import adds it to the destination workspace as Referenced.
 *
 * A workspace is always exported with its dependencies: without them the file would hold only the workspace,
 * which import doesn't write. So the file holds the assets the workspace created and what they use.
 */
export async function exportAssets(
  source: TableauClient,
  targets: ExportTarget[],
  targetVersion: AnalyticsVersion,
  options: ExportOptions = {}
): Promise<ExportResult> {
  const debug = options.debug ?? debugLog('export');
  const assets = checkTargets(targets);
  const isWorkspace = assets[0].type === ASSET_TYPE.Workspace;
  const maxRelease = options.apiVersion ? parseApiVersion(options.apiVersion) : undefined;
  if (maxRelease !== undefined && maxRelease < FIRST_EXPORT_RELEASE) {
    const first = { major: FIRST_EXPORT_RELEASE, patch: 0 };
    throw messages.createError(
      'error.ApiVersionTooLow',
      [options.apiVersion, apiVersionFor(first), releaseNameFor(first)],
      [apiVersionFor(first)]
    );
  }
  const sourceVersion = await source.getAnalyticsVersion();
  if (sourceVersion.major < FIRST_EXPORT_RELEASE) {
    const first = { major: FIRST_EXPORT_RELEASE, patch: 0 };
    throw createNamedError(
      messages,
      'error.SourceReleaseTooOld',
      'ExportApiUnavailableError',
      [
        source.username,
        releaseNameFor(sourceVersion),
        apiVersionFor(sourceVersion),
        releaseNameFor(first),
        apiVersionFor(first),
      ],
      undefined,
      [messages.getMessage('action.SourceReleaseTooOld', [releaseNameFor(first), source.username])]
    );
  }
  const version = capAnalyticsVersion(minAnalyticsVersion(sourceVersion, targetVersion), maxRelease);
  // The export call itself goes to the source org's REST version, capped the same way.
  const callVersion = capAnalyticsVersion(sourceVersion, maxRelease);
  debug(
    `Source org ${source.orgId} is at ${formatAnalyticsVersion(sourceVersion)}, target at ${formatAnalyticsVersion(
      targetVersion
    )}${options.apiVersion ? `, --api-version ${options.apiVersion}` : ''}: reading at ${formatAnalyticsVersion(
      version
    )} with REST v${apiVersionFor(callVersion)}`
  );

  const request = buildRequest(version, isWorkspace, options, assets);
  debug(
    `Exporting ${assets.map((a) => `${a.type} ${a.apiName}`).join(', ')} in one call${
      request.includeDependencies ? ', with dependencies' : ''
    }${request.includeShares ? ', with shares' : ''}`
  );
  let zip: Buffer;
  try {
    zip = await source.exportMetadata(request, callVersion);
  } catch (e) {
    // A version below the org's own came from --target-version or --api-version; say so if the server refuses it.
    const lowered = compareAnalyticsVersions(version, sourceVersion) < 0 ? request.targetVersion : undefined;
    throw exportError(e, source.username, lowered);
  }
  debug(`Export API returned ${zip.length} bytes`);

  let parsed: ExportZip;
  try {
    parsed = await readExportZip(zip);
  } catch (e) {
    throw unexpected(e instanceof Error ? e.message : String(e), e);
  }
  checkExportZip(parsed, request);
  for (const { manifest: entry, metadata } of parsed.entries) {
    const refs = metadata.dependencies;
    debug(
      `Read ${entry.type} ${entry.apiName}${entry.requested ? '' : ' (dependency)'}. Depends on: ${
        refs.length > 0
          ? refs.map((d) => `${d.type} ${d.apiName}${d.assetUsageType ? ` (${d.assetUsageType})` : ''}`).join(', ')
          : 'nothing'
      }`
    );
  }

  const bundle = bundleFromExportZip(parsed);
  bundle.assets = importOrder(bundle.assets);
  if (bundle.assets.length === 0) {
    throw messages.createError('error.NothingToExport', [assets[0].apiName]);
  }
  const requested = isWorkspace
    ? []
    : assets.flatMap(
        ({ type, apiName }) =>
          bundle.assets.find((a) => a.type === type && a.name.toLowerCase() === apiName.toLowerCase()) ?? []
      );
  const needs = requiredInTarget(bundle).map((d) => `${d.type} ${d.name}`);
  debug(
    `File has ${bundle.assets.length} asset(s): ${bundle.assets.map((a) => `${a.type} ${a.name}`).join(', ')}. ` +
      `Target must already have: ${needs.length > 0 ? needs.join(', ') : 'nothing'}`
  );
  return {
    zip,
    fileName: exportZipFileName(parsed.manifest.exportedDate),
    bundle,
    requested,
  };
}

function buildRequest(
  version: AnalyticsVersion,
  isWorkspace: boolean,
  options: ExportOptions,
  assets: ExportTarget[]
): ExportRequest {
  if (options.includeShares && !assets.every((a) => SHAREABLE_TYPES.has(a.type))) {
    throw messages.createError('error.SharesUnsupportedType');
  }
  return {
    targetVersion: formatAnalyticsVersion(version),
    includeDependencies: isWorkspace || Boolean(options.withDependencies),
    ...(options.includeShares ? { includeShares: true } : {}),
    assets: assets.map(({ apiName, type }) => ({ apiName, type })),
  };
}

/** The targets, without repeats, once checked: valid API names, a workspace alone, at most one call's worth. */
function checkTargets(targets: ExportTarget[]): ExportTarget[] {
  const assets = uniqueTargets(targets);
  if (assets.length === 0) {
    throw new Error('exportAssets needs at least one asset');
  }
  assets.forEach(({ type, apiName }) => assertApiName(type, apiName));
  if (assets.length > 1 && assets.some((a) => a.type === ASSET_TYPE.Workspace)) {
    throw messages.createError('error.WorkspaceWithOtherAssets');
  }
  if (assets.length > MAX_ASSETS_PER_CALL) {
    throw messages.createError('error.TooManyRequested', [assets.length, MAX_ASSETS_PER_CALL]);
  }
  return assets;
}

/** The targets without repeats (API names are case-insensitive), in the order first given. */
export function uniqueTargets(targets: ExportTarget[]): ExportTarget[] {
  const seen = new Set<string>();
  return targets.filter(({ type, apiName }) => {
    const key = `${type}:${apiName.toLowerCase()}`;
    return seen.has(key) ? false : (seen.add(key), true);
  });
}

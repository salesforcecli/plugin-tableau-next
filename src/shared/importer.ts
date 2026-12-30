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
import { Messages, SfError } from '@salesforce/core';
import { JsonMap } from '@salesforce/ts-types';
import { AssetRef, AssetType, Bundle, BundleAsset, importOrder } from './bundle.js';
import { DebugLog, debugLog } from './debug.js';
import { createNamedError } from './errors.js';
import { decodeHtmlEntities } from './convert.js';
import {
  FIRST_IMPORT_VERSION,
  IMPORT_LIMITS,
  ImportApiError,
  ImportJob,
  ImportJobAsset,
  SharePreview,
  importError,
  isJobDone,
  norm,
} from './metadataImport.js';
import { TableauClient } from './tableauClient.js';
import {
  AnalyticsVersion,
  apiVersionFor,
  capAnalyticsVersion,
  compareAnalyticsVersions,
  formatAnalyticsVersion,
  parseAnalyticsVersion,
  parseApiVersion,
} from './version.js';

Messages.importMessagesDirectoryFromMetaUrl(import.meta.url);
const messages = Messages.loadMessages('@salesforce/plugin-tableau-next', 'importer');

export type ImportAction =
  | 'created'
  | 'updated'
  | 'skipped'
  | 'would-create'
  | 'would-update'
  /** A referenced asset was added to the destination workspace as Referenced. */
  | 'referenced'
  | 'would-reference'
  /** The destination workspace already has the referenced asset (Referenced or Created); left as it is. */
  | 'already-referenced';

export type AssetResult = {
  type: AssetType;
  name: string;
  action: ImportAction;
  id?: string;
  /** Dry-run only: the server's preview of what it would do with the asset's shares. */
  sharePreview?: SharePreview | null;
  /** Real import only: the server's outcome for the asset's shares. */
  shareOutcome?: JsonMap | null;
};

/** How long the import waits, and for how long between looks. Only tests change these. */
export type ImportTiming = {
  /** First wait between two looks at the job; it grows by half each time up to `maxPollMs`. */
  pollMs: number;
  maxPollMs: number;
  /** How long to wait for the job to end. */
  timeoutMs: number;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
};

const DEFAULT_TIMING: ImportTiming = {
  pollMs: 2000,
  maxPollMs: 10_000,
  timeoutMs: 10 * 60_000,
  sleep: async (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
};

export type ImportOptions = {
  destinationWorkspace: string;
  dryRun: boolean;
  /**
   * Whether assets that already exist in the destination workspace are overwritten (conflict mode Upsert). Without
   * it the import fails, before writing anything (and in a dry run too), listing every asset that exists.
   */
  overwrite: boolean;
  /** Apply the file's shares to the assets the import creates. The server decides what to do on updates. */
  applyShares?: boolean;
  /** The file's bytes: sent as they are. */
  zip: Buffer;
  /** Called with what the import is waiting for, to show the user. */
  progress?: (message: string) => void;
  /** Called with the id of the metadata-import job as soon as it starts, so the caller can show it whatever the outcome. */
  onJob?: (jobId: string) => void;
  /** `--api-version`: the REST version of the calls can't be higher than this, and it can't be lower than the file's. */
  apiVersion?: string;
  debug?: DebugLog;
  timing?: Partial<ImportTiming>;
};

/**
 * Imports the assets of an export file into the target org with the server's metadata-import API: one call
 * starts a job, and the plugin waits for it. The server checks the file, orders the assets, links them to what
 * they depend on, writes them and reports each one; the plugin only checks what it can before sending (the
 * file's size, the target's release and version, the workspace) and turns the job into a result or an error.
 */
export async function importBundle(
  client: TableauClient,
  bundle: Bundle,
  options: ImportOptions
): Promise<AssetResult[]> {
  const debug = options.debug ?? debugLog('import');
  const timing = { ...DEFAULT_TIMING, ...options.timing };
  const assets = importOrder(bundle.assets);
  debug(
    `File has ${assets.length} asset(s), exported at ${bundle.exportedAtVersion}${
      bundle.source ? ` from org ${bundle.source.orgId}` : ''
    }`
  );

  checkLimits(options.zip, assets.length);

  const target = await checkVersions(client, bundle, options.apiVersion, debug);
  const workspace = await findWorkspace(client, options.destinationWorkspace);
  debug(`Workspace ${options.destinationWorkspace}: ${workspace ? `found (${String(workspace.id)})` : 'not found'}`);
  if (!workspace) {
    throw messages.createError('error.WorkspaceNotFound', [options.destinationWorkspace]);
  }
  if (typeof workspace.id !== 'string' || workspace.id === '') {
    // Without the id the server would be given a name, and it creates a workspace it doesn't find.
    throw messages.createError('error.UnexpectedImportResponse', ['the workspace lookup has no id']);
  }

  const request = {
    // The id, not the name: the server creates a workspace it doesn't find, and this import must not.
    targetWorkspaceIdOrApiName: workspace.id,
    conflictMode: options.overwrite ? ('Upsert' as const) : ('CreateOnly' as const),
    validateOnly: options.dryRun,
    ...(options.applyShares ? { applyShares: true } : {}),
  };
  options.progress?.(messages.getMessage('progress.starting'));
  const started = await startJob(client, options.zip, request, target, client.username);
  debug(`Import job ${started.jobId} started (${started.status})`);
  options.onJob?.(started.jobId);
  const job = await waitForJob(client, started, target, options, timing, debug);
  debug(`Import job ${job.jobId} ended: ${job.status}`);
  return jobResults(job, assets, options, bundle.workspace?.referenced ?? [], target);
}

/** The server's limits, so a file over one fails here with the number rather than as a 400 from the server. */
function checkLimits(zip: Buffer, assetCount: number): void {
  const mb = (bytes: number): string => (bytes / (1024 * 1024)).toFixed(1);
  const tooLarge = (problem: string): SfError =>
    createNamedError(messages, 'error.ImportFileTooLarge', 'ImportFileTooLargeError', [
      problem,
      mb(IMPORT_LIMITS.maxCompressedBytes),
      IMPORT_LIMITS.maxAssets,
    ]);
  if (assetCount > IMPORT_LIMITS.maxAssets) {
    throw tooLarge(`it has ${assetCount} assets`);
  }
  if (zip.length > IMPORT_LIMITS.maxCompressedBytes) {
    throw tooLarge(`it is ${mb(zip.length)} MB`);
  }
}

/**
 * Checks what decides whether the API can take the file, and returns the version the calls are made at: the
 * target's, capped by --api-version.
 */
async function checkVersions(
  client: TableauClient,
  bundle: Bundle,
  apiVersion: string | undefined,
  debug: DebugLog
): Promise<AnalyticsVersion> {
  const fileVersion = parseAnalyticsVersion(bundle.exportedAtVersion);
  const maxRelease = apiVersion ? parseApiVersion(apiVersion) : undefined;
  if (maxRelease !== undefined && maxRelease < FIRST_IMPORT_VERSION.major) {
    throw messages.createError(
      'error.ApiVersionTooLow',
      [apiVersion ?? '', apiVersionFor({ major: FIRST_IMPORT_VERSION.major, patch: 0 })],
      [apiVersionFor({ major: FIRST_IMPORT_VERSION.major, patch: 0 })]
    );
  }
  if (maxRelease !== undefined && maxRelease < fileVersion.major) {
    throw messages.createError(
      'error.ApiVersionBelowFile',
      [apiVersion ?? '', formatAnalyticsVersion(fileVersion)],
      [apiVersionFor(fileVersion), apiVersion ?? '']
    );
  }
  const target = await client.getAnalyticsVersion();
  debug(`File version ${formatAnalyticsVersion(fileVersion)}, target org version ${formatAnalyticsVersion(target)}`);
  // The target's patch isn't checked against the first release with the API: a dev org reports only its release
  // ("264"), which reads as patch 0. The API refuses a target without it, and the error says so (see importError).
  if (compareAnalyticsVersions(fileVersion, target) > 0) {
    throw messages.createError('error.TargetVersionTooLow', [
      formatAnalyticsVersion(fileVersion),
      formatAnalyticsVersion(target),
    ]);
  }
  return capAnalyticsVersion(target, maxRelease);
}

/** Starts the job. A refusal (another import running, a limit, a closed gate) is reported as the server gave it. */
async function startJob(
  client: TableauClient,
  zip: Buffer,
  request: {
    targetWorkspaceIdOrApiName: string;
    conflictMode: 'CreateOnly' | 'Upsert';
    validateOnly: boolean;
    applyShares?: boolean;
  },
  version: AnalyticsVersion,
  org: string
): Promise<ImportJob> {
  try {
    return await client.startMetadataImport(zip, request, version);
  } catch (e) {
    throw importError(e, org);
  }
}

/** Looks at the job until it ends (Succeeded or Failed), backing off from `pollMs` to `maxPollMs`. */
async function waitForJob(
  client: TableauClient,
  started: ImportJob,
  version: AnalyticsVersion,
  options: ImportOptions,
  timing: ImportTiming,
  debug: DebugLog
): Promise<ImportJob> {
  const deadline = timing.now() + timing.timeoutMs;
  let job = started;
  let wait = timing.pollMs;
  while (!isJobDone(job)) {
    if (timing.now() >= deadline) {
      throw messages.createError('error.ImportTimeout', [job.jobId, Math.round(timing.timeoutMs / 60_000)]);
    }
    // eslint-disable-next-line no-await-in-loop
    await timing.sleep(wait);
    wait = Math.min(Math.round(wait * 1.5), timing.maxPollMs);
    try {
      // eslint-disable-next-line no-await-in-loop
      job = await client.getMetadataImport(started.jobId, version);
    } catch (e) {
      // The job was started, so this isn't "could not start": say that it may still be running.
      throw e instanceof ImportApiError
        ? messages.createError('error.ImportPollFailed', [job.jobId, e.message], [], e)
        : e;
    }
    const done = (job.assets ?? []).filter((a) => ['succeeded', 'failed', 'skipped'].includes(norm(a.status))).length;
    debug(`Import job ${job.jobId}: ${job.status}, ${done} of ${(job.assets ?? []).length} asset(s) done`);
    options.progress?.(messages.getMessage('progress.job', [job.jobId, job.status, done, (job.assets ?? []).length]));
  }
  return job;
}

const sameAsset = (a: ImportJobAsset, b: { type: string; name: string }): boolean =>
  norm(a.type) === norm(b.type) && a.apiName.toLowerCase() === b.name.toLowerCase();

const isUpdate = (a: ImportJobAsset): boolean => norm(a.operation) === 'update';

/** The share fields to keep on the result, only when applyShares was asked for. */
function shareFields(r: ImportJobAsset, options: ImportOptions): Pick<AssetResult, 'sharePreview' | 'shareOutcome'> {
  if (!options.applyShares) {
    return {};
  }
  return {
    ...(r.sharePreview !== undefined ? { sharePreview: r.sharePreview } : {}),
    ...(r.shareOutcome !== undefined ? { shareOutcome: r.shareOutcome } : {}),
  };
}

/**
 * The job as the plugin's result, in the file's order. A job that failed becomes an error (see jobError). The
 * assets a workspace only references come back as extra entries of the job (reference results).
 */
function jobResults(
  job: ImportJob,
  assets: BundleAsset[],
  options: ImportOptions,
  referenced: AssetRef[],
  version: AnalyticsVersion
): AssetResult[] {
  const results = job.assets ?? [];
  if (norm(job.status) !== 'succeeded' || results.some((a) => norm(a.status) === 'failed')) {
    throw jobError(job, assets, options, version);
  }
  const out: AssetResult[] = assets.map((asset): AssetResult => {
    const r = results.find((j) => sameAsset(j, asset));
    if (!r) {
      throw messages.createError('error.UnexpectedImportResponse', [
        `the job has no result for ${asset.type} ${asset.name}`,
      ]);
    }
    const status = norm(r.status);
    // A dry run answers WouldCreate or WouldUpdate; an Upsert dry run may still say Succeeded (server gap).
    const expected = options.dryRun ? ['wouldcreate', 'wouldupdate', 'succeeded'] : ['succeeded'];
    if (!expected.includes(status)) {
      throw messages.createError('error.UnexpectedImportResponse', [
        `${asset.type} ${asset.name} has the status "${r.status}" in a job that succeeded`,
      ]);
    }
    const update = isUpdate(r) || status === 'wouldupdate';
    if (options.dryRun) {
      return {
        type: asset.type,
        name: asset.name,
        action: update ? 'would-update' : 'would-create',
        ...shareFields(r, options),
      };
    }
    return {
      type: asset.type,
      name: asset.name,
      action: update ? 'updated' : 'created',
      ...(r.targetId ? { id: r.targetId } : {}),
      ...shareFields(r, options),
    };
  });
  // Reference results (assets the workspace only references); not part of the file's own assets.
  // Only the references the file lists: the server may report others (the model a visualization uses).
  for (const r of results.filter((j) => !assets.some((a) => sameAsset(j, a)))) {
    const kind = `${norm(r.operation)} ${norm(r.status)}`;
    const ref = referenced.find((x) => sameAsset(r, x));
    if (!kind.includes('referenc') || !ref) {
      continue;
    }
    const already = kind.includes('already');
    out.push({
      type: ref.type,
      name: ref.name,
      action: already ? 'already-referenced' : options.dryRun ? 'would-reference' : 'referenced',
      ...(r.targetId ? { id: r.targetId } : {}),
    });
  }
  return out;
}

/** An asset the import didn't save, and why: its save failed, or it comes after the one that did. */
export type UnsavedAsset = {
  type: AssetType;
  name: string;
  /**
   * What the import was going to do: 'create' or 'update'. Saved assets (AssetResult) use the past tense,
   * 'created' or 'updated', so match on each array's own values.
   */
  action: 'create' | 'update' | 'reference';
  reason: 'failed' | 'not-attempted';
};

/**
 * The exit code of an import that saved some assets before it failed: partial success, as other sf
 * commands use it. A failure that saved nothing exits 1.
 */
export const PARTIAL_SUCCESS_EXIT_CODE = 68;

/**
 * What `error.data` holds on a failed import, so `--json` callers see what was and wasn't saved. `jobId` is the
 * metadata-import job, to look up with GET .../metadata-import/<jobId>.
 */
export type ImportFailureData = { saved: AssetResult[]; notSaved: UnsavedAsset[]; jobId: string };

const reasonOf = (a: ImportJobAsset): string =>
  decodeHtmlEntities(a.message ?? '')
    .replace(/\.$/, '')
    .trim();

/** `  - <Type> <name>` for each asset, with the server's detail when it gave one. */
function listAssets(failed: ImportJobAsset[]): string {
  return failed.map((a) => `  - ${a.type} ${a.apiName}${reasonOf(a) ? `: ${reasonOf(a)}` : ''}`).join('\n');
}

/** The Data 360 objects (or dataspaces) the server says are missing, one per line; the assets' own list if it named none. */
function listDataObjects(failed: ImportJobAsset[], dataspace: boolean): string {
  const lines = failed.flatMap((a) =>
    (a.dataCloudDependencies ?? [])
      .filter((d) => d.found === false || ['false', 'notfound', 'missing'].includes(norm(String(d.found))))
      .filter((d) => (norm(d.type) === 'dataspace') === dataspace)
      .map((d) => `  - ${[d.type, d.name].filter(Boolean).join(' ')}`)
  );
  return lines.length > 0 ? [...new Set(lines)].join('\n') : listAssets(failed);
}

/** The error for the first failed asset's code, with the server's detail added. */
function failureError(
  code: string,
  first: ImportJobAsset | undefined,
  same: ImportJobAsset[],
  workspace: string,
  what: string,
  job: ImportJob,
  version: AnalyticsVersion
): SfError {
  switch (code) {
    case 'assetexists':
      return messages.createError('error.AssetsExist', [workspace, listAssets(same)]);
    case 'assetinotherworkspace':
      return messages.createError('error.AssetInOtherWorkspace', [workspace, listAssets(same)]);
    case 'missingdependencies':
      return messages.createError('error.MissingDependencies', [listAssets(same)]);
    case 'missingdataobjects':
      return messages.createError('error.MissingDataObjects', [listDataObjects(same, false)]);
    case 'dataspacemismatch':
      return messages.createError('error.DataspaceMismatch', [listDataObjects(same, true)]);
    case 'accessdenied':
      return createNamedError(
        messages,
        first?.type === 'SemanticModel' ? 'error.SemanticModelAccessDenied' : 'error.AccessDenied',
        'AccessDeniedError',
        [what, first ? reasonOf(first) : '', '']
      );
    default: {
      if (code.includes('referenced')) {
        return messages.createError('error.MissingReferencedAssets', [listAssets(same)]);
      }
      if (first && !reasonOf(first) && !first.errorCode) {
        // The API failed the asset and said nothing, which it does when the asset exists already, among others.
        return createNamedError(messages, 'error.ImportFailedNoReason', 'ImportFailedError', [what], undefined, [
          messages.getMessage('error.ImportFailedNoReason.readJob', [apiVersionFor(version), job.jobId]),
        ]);
      }
      const reason = first
        ? reasonOf(first) || (first.errorCode ?? '')
        : decodeHtmlEntities(job.message ?? 'unknown error');
      return messages.createError('error.ImportFailed', [what, reason.replace(/\.$/, ''), '']);
    }
  }
}

/**
 * Turns a failed job into an error that says what failed and what is already in the target org. The error is
 * named for the first failed asset's `errorCode`, which the NUTs and scripts match on; the message is built here,
 * from the plugin's own text, with the server's detail added. If assets were saved first, the error also
 * lists what was saved and what wasn't, exits with 68 and carries both lists in its `data`.
 */
function jobError(job: ImportJob, assets: BundleAsset[], options: ImportOptions, version: AnalyticsVersion): SfError {
  const results = job.assets ?? [];
  const failed = results.filter((a) => norm(a.status) === 'failed');
  const saved: AssetResult[] = options.dryRun
    ? []
    : assets.flatMap((asset): AssetResult[] => {
        const a = results.find((j) => sameAsset(j, asset));
        return a && norm(a.status) === 'succeeded'
          ? [
              {
                type: asset.type,
                name: asset.name,
                action: isUpdate(a) ? 'updated' : 'created',
                ...(a.targetId ? { id: a.targetId } : {}),
              },
            ]
          : [];
      });
  const notSaved: UnsavedAsset[] = assets
    .filter((asset) => !saved.some((s) => s.type === asset.type && s.name.toLowerCase() === asset.name.toLowerCase()))
    .map((asset) => {
      const r = results.find((j) => sameAsset(j, asset));
      return {
        type: asset.type,
        name: asset.name,
        action: r && isUpdate(r) ? 'update' : options.overwrite ? 'update' : 'create',
        reason: r && norm(r.status) === 'failed' ? 'failed' : 'not-attempted',
      } satisfies UnsavedAsset;
    });
  // A job that failed with no failed asset (for example, it was cancelled) is its own failure.
  const first = failed[0];
  const code = norm(first?.errorCode);
  const same = first ? failed.filter((a) => norm(a.errorCode) === code) : [];
  const workspace = options.destinationWorkspace;
  const what = first ? `import ${first.type} "${first.apiName}"` : 'import the assets';

  const error = failureError(code, first, same, workspace, what, job, version);
  // Every failure names the job, so it can be read as the API reports it.
  error.message = `${error.message}\n${messages.getMessage('info.jobId', [job.jobId])}`;

  if (saved.length === 0) {
    return error.setData({ saved, notSaved, jobId: job.jobId } satisfies ImportFailureData);
  }
  // Joined here rather than written as one multi-line message: on Windows the messages file is checked out
  // with CRLF line endings, which would end up in the output.
  const details = [
    '',
    messages.getMessage('partialImport.saved'),
    ...saved.map((a) => `  - ${a.type} ${a.name} (${a.action}${a.id ? `, ${a.id}` : ''})`),
    messages.getMessage('partialImport.notSaved'),
    ...notSaved.map(
      (a) =>
        `  - ${a.type} ${a.name} (${messages.getMessage(
          a.reason === 'failed' ? 'partialImport.failed' : 'partialImport.notAttempted',
          [a.action]
        )})`
    ),
    // Updates aren't rolled back: the target now mixes the file's versions with the previous ones.
    ...(saved.some((a) => a.action === 'updated') ? [messages.getMessage('partialImport.mixedVersions')] : []),
  ].join('\n');
  error.message = `${error.message}\n${details}`;
  error.actions = [...(error.actions ?? []), messages.getMessage('partialImport.rerun')];
  error.exitCode = PARTIAL_SUCCESS_EXIT_CODE;
  return error.setData({ saved, notSaved, jobId: job.jobId } satisfies ImportFailureData);
}

async function findWorkspace(client: TableauClient, name: string): Promise<Record<string, unknown> | undefined> {
  try {
    return await client.findWorkspace(name);
  } catch (e) {
    if (isAccessDenied(e)) {
      throw messages.createError('error.WorkspaceAccessDenied', [name], [], toError(e));
    }
    throw e;
  }
}

function isAccessDenied(e: unknown): boolean {
  if (e === null || typeof e !== 'object') {
    return false;
  }
  const err = e as { errorCode?: string; name?: string; message?: string };
  return /access denied|access_denied|insufficient_access|forbidden|don't have access|lacks the required/i.test(
    [err.errorCode, err.name, err.message].filter(Boolean).join(' ')
  );
}

/** Keeps a non-Error rejection (a string, a plain object) as the cause instead of dropping it. */
function toError(e: unknown): Error {
  return e instanceof Error ? e : new Error(typeof e === 'string' ? e : JSON.stringify(e) ?? String(e));
}

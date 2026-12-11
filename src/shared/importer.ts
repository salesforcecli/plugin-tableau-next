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
import {
  AssetRef,
  AssetType,
  Bundle,
  BundleAsset,
  Dependency,
  externalDependencies,
  importOrder,
  TableauAssetType,
} from './bundle.js';
import { DebugLog, debugLog } from './debug.js';
import { createNamedError } from './errors.js';
import { decodeHtmlEntities } from './convert.js';
import { withoutSourceFields as stripSourceFields } from './metadataExport.js';
import { DataObjectRef, semanticModelDataObjects } from './sdmConvert.js';
import { describeError, errorCodeOf, TableauClient } from './tableauClient.js';
import {
  AnalyticsVersion,
  apiVersionFor,
  compareAnalyticsVersions,
  formatAnalyticsVersion,
  parseAnalyticsVersion,
  parseApiVersion,
} from './version.js';

Messages.importMessagesDirectoryFromMetaUrl(import.meta.url);
const messages = Messages.loadMessages('@salesforce/plugin-tableau-next', 'importer');

// The Connect payloads are large and version-dependent; only the parts we reshape are typed.
/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument */
type Json = Record<string, any>;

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

export type AssetResult = { type: AssetType; name: string; action: ImportAction; id?: string };

export type ImportOptions = {
  destinationWorkspace: string;
  dryRun: boolean;
  /**
   * Whether assets that already exist in the destination workspace are overwritten. Without it the import fails,
   * before writing anything (and in a dry run too), listing every asset that exists.
   */
  overwrite: boolean;
  log: (message: string) => void;
  /** `--api-version`: lookups use it through the connection; writes, at the file's version, must not exceed it. */
  apiVersion?: string;
  debug?: DebugLog;
};

/**
 * Imports the assets of an export file into the target org.
 *
 * Everything that can fail is checked before the first write: version, workspace, every dependency, the
 * dataspaces and Data 360 tables the semantic models use, and, without `overwrite`, that none of the assets
 * already exists. References are then switched from source-org ids to target-org ids, looked up by API name.
 */
export async function importBundle(
  client: TableauClient,
  bundle: Bundle,
  options: ImportOptions
): Promise<AssetResult[]> {
  const debug = options.debug ?? debugLog('import');
  debug(
    `File has ${bundle.assets.length} asset(s), exported at ${bundle.exportedAtVersion}${
      bundle.source ? ` from org ${bundle.source.orgId}` : ''
    }`
  );
  assertNoDataApps(bundle);
  const version = await checkVersion(client, bundle, options.apiVersion, debug);

  const workspace = await findWorkspace(client, options.destinationWorkspace);
  debug(`Workspace ${options.destinationWorkspace}: ${workspace ? `found (${String(workspace.id)})` : 'not found'}`);
  if (!workspace) {
    throw messages.createError('error.WorkspaceNotFound', [options.destinationWorkspace]);
  }

  const assets = importOrder(bundle.assets);
  // Independent lookups; run them together.
  const [depsResult, { existing, workspaceAssets }, refsResult] = await Promise.all([
    settle(resolveDependencies(client, assets, debug)),
    findExisting(client, assets, workspace, debug),
    settle(checkReferenced(client, bundle, assets, debug)),
    checkDataObjects(client, assets, options.log, debug),
    checkDataspaces(client, assets, debug),
  ]);
  const [ids, referencedIds] = bothChecked(depsResult, refsResult);
  const plan = assets.map((asset) => ({ asset, exists: existing.has(key(asset.type, asset.name)) }));
  const already = plan.filter((p) => p.exists);
  if (already.length > 0 && !options.overwrite) {
    const list = already.map(({ asset }) => `  - ${asset.type} ${asset.name}`).join('\n');
    throw messages.createError('error.AssetsExist', [String(workspace.name), list]);
  }
  debug(
    `Checks passed. Plan: ${plan
      .map(({ asset, exists }) => `${exists ? 'update' : 'create'} ${asset.type} ${asset.name}`)
      .join(', ')}`
  );

  const references = planReferences(bundle, [ids, referencedIds], workspaceAssets);
  debug(
    `References: ${
      references.length > 0
        ? references.map(({ ref, has }) => `${ref.type} ${ref.name} (${has ? 'already there' : 'to add'})`).join(', ')
        : 'none'
    }`
  );

  if (options.dryRun) {
    return [
      ...plan.map(
        ({ asset, exists }): AssetResult => ({
          type: asset.type,
          name: asset.name,
          action: exists ? 'would-update' : 'would-create',
        })
      ),
      ...references.map(
        ({ ref, has }): AssetResult => ({
          type: ref.type,
          name: ref.name,
          action: has ? 'already-referenced' : 'would-reference',
        })
      ),
    ];
  }

  const results: AssetResult[] = [];
  for (const [index, { asset, exists }] of plan.entries()) {
    const body = remap(withoutSourceFields(asset), ids, workspace);
    debug(`${asset.type} ${asset.name} references in the target org: ${describeReferences(asset, body)}`);
    options.log(
      `${exists ? 'Updating' : 'Creating'} ${asset.type} ${asset.name} at version ${formatAnalyticsVersion(version)}`
    );
    // Sequential on purpose: a dashboard needs the ids of the visualizations saved before it, and a
    // visualization the id of its semantic model.
    let saved: Json;
    try {
      // eslint-disable-next-line no-await-in-loop
      saved = await save(client, asset, body, exists, version);
    } catch (e) {
      debug(`Saving ${asset.type} ${asset.name} failed: ${describeError(e)}`);
      throw writeError(e, { asset, exists }, results, plan.slice(index + 1));
    }
    const id = typeof saved?.id === 'string' ? saved.id : undefined;
    debug(`${exists ? 'Updated' : 'Created'} ${asset.type} ${asset.name}: id ${id ?? 'not returned'}`);
    if (asset.type !== 'Dashboard' && id) {
      ids.set(key(asset.type, asset.name), id);
    }
    results.push({ type: asset.type, name: asset.name, action: exists ? 'updated' : 'created', id });
  }

  await addReferences(client, workspace, references, results, options.log, debug);
  return results;
}

type PlannedReference = { ref: AssetRef; id: string; has: boolean };

/**
 * What the workspace only references, with its target-org id (found by the dependency check or the reference
 * check) and whether the destination workspace already has it, in either usage.
 */
function planReferences(
  bundle: Bundle,
  idMaps: Array<Map<string, string>>,
  workspaceAssets: Map<string, string>
): PlannedReference[] {
  const seen = new Set<string>();
  return (bundle.workspace?.referenced ?? []).flatMap((ref) => {
    if (seen.has(key(ref.type, ref.name))) {
      return [];
    }
    seen.add(key(ref.type, ref.name));
    const id = idMaps.map((m) => m.get(key(ref.type, ref.name))).find((i) => i !== undefined);
    // The checks passed, so every reference has an id.
    return id === undefined ? [] : [{ ref, id, has: workspaceAssets.has(id) }];
  });
}

/** Adds each reference the destination workspace doesn't have yet, one at a time; stops at the first failure. */
async function addReferences(
  client: TableauClient,
  workspace: Json,
  references: PlannedReference[],
  results: AssetResult[],
  log: (message: string) => void,
  debug: DebugLog
): Promise<void> {
  for (const [index, { ref, id, has }] of references.entries()) {
    if (has) {
      results.push({ type: ref.type, name: ref.name, action: 'already-referenced', id });
      continue;
    }
    log(`Adding ${ref.type} ${ref.name} to the workspace as Referenced`);
    try {
      // Sequential, like the saves.
      // eslint-disable-next-line no-await-in-loop
      const added = await client.addReferencedAsset(String(workspace.id ?? workspace.name), ref.type, id);
      if (!added) {
        // 304: the workspace already has it.
        debug(`${ref.type} ${ref.name}: the workspace already has it (304)`);
        results.push({ type: ref.type, name: ref.name, action: 'already-referenced', id });
        continue;
      }
    } catch (e) {
      if (!isDuplicate(e)) {
        debug(`Adding ${ref.type} ${ref.name} failed: ${describeError(e)}`);
        throw referenceError(
          e,
          ref,
          results,
          references.slice(index + 1).map((r) => r.ref)
        );
      }
      debug(`${ref.type} ${ref.name}: the workspace already has it`);
      results.push({ type: ref.type, name: ref.name, action: 'already-referenced', id });
      continue;
    }
    debug(`Referenced ${ref.type} ${ref.name}: ${id}`);
    results.push({ type: ref.type, name: ref.name, action: 'referenced', id });
  }
}

type Settled<T> = { value?: T; error?: unknown };

/** Lets two checks both finish, so a run can report what each found missing. */
async function settle<T>(p: Promise<T>): Promise<Settled<T>> {
  try {
    return { value: await p };
  } catch (error) {
    return { error };
  }
}

/** The two id maps, or the error of whichever check failed (one error naming both lists if both did). */
function bothChecked(
  deps: Settled<Map<string, string>>,
  refs: Settled<Map<string, string>>
): [Map<string, string>, Map<string, string>] {
  if (deps.error !== undefined && refs.error !== undefined) {
    throw mergeErrors(deps.error, refs.error);
  }
  if (deps.error !== undefined || refs.error !== undefined) {
    throw deps.error ?? refs.error;
  }
  return [deps.value ?? new Map<string, string>(), refs.value ?? new Map<string, string>()];
}

/** One error that carries both lists of missing assets (the dependency check and the reference check). */
function mergeErrors(first: unknown, second: unknown): unknown {
  if (first instanceof SfError && second instanceof SfError) {
    first.message = `${first.message}\n\n${second.message}`;
    return first;
  }
  return first;
}

/**
 * The workspace assets API answers an asset it already has with 304 DUPLICATE_VALUE (jsforce may surface it as
 * an error).
 */
function isDuplicate(e: unknown): boolean {
  const err = e as { errorCode?: string; statusCode?: number; message?: string } | null;
  return Boolean(err && `${err.errorCode ?? ''} ${err.message ?? ''}`.includes('DUPLICATE_VALUE'));
}

/**
 * Like writeError, for a reference that couldn't be added: the assets were saved (and the references before it
 * added), the failed reference and the ones after it weren't. Running the import again finishes the job.
 */
function referenceError(e: unknown, failed: AssetRef, saved: AssetResult[], remaining: AssetRef[]): SfError {
  const reason = decodeHtmlEntities(e instanceof Error ? e.message : String(e)).replace(/\.$/, '');
  const unsaved = (r: AssetRef, why: UnsavedAsset['reason']): UnsavedAsset => ({
    type: r.type,
    name: r.name,
    action: 'reference',
    reason: why,
  });
  const notSaved = [unsaved(failed, 'failed'), ...remaining.map((r) => unsaved(r, 'not-attempted'))];
  const details = [
    '',
    messages.getMessage('partialImport.saved'),
    ...(saved.length > 0
      ? saved.map((a) => `  - ${a.type} ${a.name} (${a.action}${a.id ? `, ${a.id}` : ''})`)
      : [`  ${messages.getMessage('partialImport.none')}`]),
    messages.getMessage('partialImport.notSaved'),
    ...notSaved.map(
      (a) =>
        `  - ${a.type} ${a.name} (${messages.getMessage(
          a.reason === 'failed' ? 'partialImport.failed' : 'partialImport.notAttempted',
          [a.action]
        )})`
    ),
  ].join('\n');
  const [messageKey, name] = isAccessDenied(e)
    ? ['error.AccessDenied', 'AccessDeniedError']
    : ['error.ImportFailed', 'ImportFailedError'];
  const error = createNamedError(
    messages,
    messageKey,
    name,
    [`add ${failed.type} "${failed.name}" to the workspace as Referenced`, reason, details],
    toError(e),
    saved.length > 0 ? [messages.getMessage('partialImport.rerun')] : []
  );
  if (saved.length > 0) {
    error.exitCode = PARTIAL_SUCCESS_EXIT_CODE;
  }
  return error.setData({ saved, notSaved } satisfies ImportFailureData);
}

async function save(
  client: TableauClient,
  asset: BundleAsset,
  body: Json,
  exists: boolean,
  version: AnalyticsVersion
): Promise<Json> {
  if (asset.type === 'SemanticModel') {
    return exists ? client.updateSemanticModel(asset.name, body, version) : client.createSemanticModel(body, version);
  }
  return exists
    ? client.updateAsset(tableauType(asset.type), asset.name, body, version)
    : client.createAsset(tableauType(asset.type), body, version);
}

async function findWorkspace(client: TableauClient, name: string): Promise<Json | undefined> {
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
  // The semantic layer says "User lacks the required Create permissions".
  return /access denied|access_denied|insufficient_access|forbidden|don't have access|lacks the required/i.test(
    [err.errorCode, err.name, err.message].filter(Boolean).join(' ')
  );
}

/** Keeps a non-Error rejection (a string, a plain object) as the cause instead of dropping it. */
function toError(e: unknown): Error {
  return e instanceof Error ? e : new Error(typeof e === 'string' ? e : JSON.stringify(e) ?? String(e));
}

/**
 * Whether the import replaced (or, in a dry run, would replace) an existing semantic model. The semantic layer
 * replaces a model in full (PUT), so definitions the target's copy has and the file doesn't are removed.
 */
export function isReplacedSemanticModel(a: AssetResult): boolean {
  return a.type === 'SemanticModel' && (a.action === 'updated' || a.action === 'would-update');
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

/** The `data` of a failed save's error, so `--json` callers see what was and wasn't saved. */
export type ImportFailureData = { saved: AssetResult[]; notSaved: UnsavedAsset[] };

type Planned = { asset: BundleAsset; exists: boolean };

/**
 * Turns a failed save into an error that says what was being saved, what is already in the target org, and
 * what isn't. jsforce errors carry no useful code, so without this the CLI prints "Error (1)".
 *
 * Saves run one at a time and the failed one stops the import, so the assets before it are saved, it and
 * the ones after it aren't. Running the same import again finds the saved ones in the destination workspace and
 * updates them in place, so it finishes the job without duplicates.
 */
function writeError(e: unknown, failed: Planned, saved: AssetResult[], remaining: Planned[]): SfError {
  // The semantic layer HTML-encodes its messages ("doesn&#39;t").
  const reason = decodeHtmlEntities(e instanceof Error ? e.message : String(e)).replace(/\.$/, '');
  const what = `${failed.exists ? 'update' : 'create'} ${failed.asset.type} "${failed.asset.name}"`;
  const unsaved = (p: Planned, why: UnsavedAsset['reason']): UnsavedAsset => ({
    type: p.asset.type,
    name: p.asset.name,
    action: p.exists ? 'update' : 'create',
    reason: why,
  });
  const notSaved = [unsaved(failed, 'failed'), ...remaining.map((p) => unsaved(p, 'not-attempted'))];
  // With one asset in the file the first line already says it all.
  const partial = saved.length > 0 || remaining.length > 0;
  // Joined here rather than written as one multi-line message: on Windows the messages file is checked out
  // with CRLF line endings, which would end up in the output.
  const details = partial
    ? [
        '',
        messages.getMessage('partialImport.saved'),
        ...(saved.length > 0
          ? saved.map((a) => `  - ${a.type} ${a.name} (${a.action}${a.id ? `, ${a.id}` : ''})`)
          : [`  ${messages.getMessage('partialImport.none')}`]),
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
        ...(saved.some(isReplacedSemanticModel) ? [messages.getMessage('partialImport.semanticModelsReplaced')] : []),
      ].join('\n')
    : '';

  const [messageKey, name] = isAccessDenied(e)
    ? [
        failed.asset.type === 'SemanticModel' ? 'error.SemanticModelAccessDenied' : 'error.AccessDenied',
        'AccessDeniedError',
      ]
    : ['error.ImportFailed', 'ImportFailedError'];
  const error = createNamedError(
    messages,
    messageKey,
    name,
    [what, reason, details],
    toError(e),
    saved.length > 0 ? [messages.getMessage('partialImport.rerun')] : []
  );
  if (saved.length > 0) {
    error.exitCode = PARTIAL_SUCCESS_EXIT_CODE;
  }
  return error.setData({ saved, notSaved } satisfies ImportFailureData);
}

/**
 * Finds which assets in the file already exist, and fails if any of them was created in another workspace.
 * API names are unique across the org, so importing one of those would change that other workspace's asset.
 * Only the file's assets must be created here; their dependencies may be referenced.
 * A semantic model records its workspace itself (workspaceId); one with no workspace may be updated.
 */
async function findExisting(
  client: TableauClient,
  assets: BundleAsset[],
  workspace: Json,
  debug: DebugLog
): Promise<{ existing: Set<string>; workspaceAssets: Map<string, string> }> {
  const workspaceAssets = await client.getWorkspaceAssets(workspace.id ?? workspace.name);
  const createdHere = new Set([...workspaceAssets].filter(([, usage]) => usage === 'Created').map(([id]) => id));
  debug(`Workspace ${String(workspace.name)} has ${workspaceAssets.size} asset(s), ${createdHere.size} created in it`);
  const found = await Promise.all(
    assets.map(async (asset) => ({
      asset,
      existing:
        asset.type === 'SemanticModel'
          ? await client.findSemanticModel(asset.name)
          : await client.findAsset(tableauType(asset.type), asset.name),
    }))
  );
  const inOtherWorkspace = (asset: BundleAsset, existing: Json): boolean =>
    asset.type === 'SemanticModel'
      ? Boolean(existing.workspaceId) && existing.workspaceId !== workspace.id
      : !createdHere.has(String(existing.id));
  for (const { asset, existing } of found) {
    debug(
      `${asset.type} ${asset.name}: ` +
        (existing
          ? `exists in the target (${String(existing.id)}), ${
              inOtherWorkspace(asset, existing) ? 'in another workspace' : 'in this workspace'
            }`
          : 'not in the target yet')
    );
  }
  const elsewhere = found.filter(({ asset, existing }) => existing && inOtherWorkspace(asset, existing));
  if (elsewhere.length > 0) {
    const list = elsewhere.map(({ asset }) => `  - ${asset.type} ${asset.name}`).join('\n');
    throw messages.createError('error.AssetInOtherWorkspace', [String(workspace.name), list]);
  }
  return {
    existing: new Set(found.filter(({ existing }) => existing).map(({ asset }) => key(asset.type, asset.name))),
    workspaceAssets,
  };
}

/**
 * The file was read at a version; the target must be at least that version to accept it. Writes go to that
 * release's REST version, so `--api-version` can't be lower: the file would have to be read lower.
 */
async function checkVersion(
  client: TableauClient,
  bundle: Bundle,
  apiVersion: string | undefined,
  debug: DebugLog
): Promise<AnalyticsVersion> {
  const bundleVersion = parseAnalyticsVersion(bundle.exportedAtVersion);
  if (apiVersion && parseApiVersion(apiVersion) < bundleVersion.major) {
    throw messages.createError(
      'error.ApiVersionBelowFile',
      [apiVersion, formatAnalyticsVersion(bundleVersion)],
      [apiVersionFor(bundleVersion), apiVersion]
    );
  }
  const targetVersion = await client.getAnalyticsVersion();
  debug(
    `File version ${formatAnalyticsVersion(bundleVersion)}, target org version ${formatAnalyticsVersion(targetVersion)}`
  );
  if (compareAnalyticsVersions(bundleVersion, targetVersion) > 0) {
    throw messages.createError('error.TargetVersionTooLow', [
      formatAnalyticsVersion(bundleVersion),
      formatAnalyticsVersion(targetVersion),
    ]);
  }
  return bundleVersion;
}

/** Finds the target-org id of every dependency, failing with the full list of anything missing. */
async function resolveDependencies(
  client: TableauClient,
  assets: BundleAsset[],
  debug: DebugLog
): Promise<Map<string, string>> {
  // Semantic models and visualizations shipped in the same file get their ids when they are saved.
  const ids = new Map<string, string>();
  const missing: Dependency[] = [];
  await Promise.all(
    externalDependencies(assets).map(async (dep) => {
      const found =
        dep.type === 'SemanticModel'
          ? await client.findSemanticModel(dep.name)
          : await client.findAsset('Visualization', dep.name);
      if (typeof found?.id === 'string') {
        ids.set(key(dep.type, dep.name), found.id);
        debug(`Dependency ${dep.type} ${dep.name}: found in the target (${found.id})`);
      } else {
        missing.push(dep);
        debug(`Dependency ${dep.type} ${dep.name}: missing from the target`);
      }
    })
  );

  if (missing.length > 0) {
    const list = missing.map((d) => `  - ${d.type} ${d.name}`).join('\n');
    throw messages.createError('error.MissingDependencies', [list]);
  }
  return ids;
}

/**
 * Finds the target-org id of every asset the workspace only references, failing with the full list of any that
 * is missing (or that the user can't see). One that an asset of the file depends on is left to resolveDependencies,
 * which already checks it and lists it; a run shows one kind of error at a time.
 */
async function checkReferenced(
  client: TableauClient,
  bundle: Bundle,
  assets: BundleAsset[],
  debug: DebugLog
): Promise<Map<string, string>> {
  const ids = new Map<string, string>();
  const dependencies = new Set(externalDependencies(assets).map((d) => key(d.type, d.name)));
  const inFile = new Set(assets.map((a) => key(a.type, a.name)));
  const toCheck = (bundle.workspace?.referenced ?? []).filter(
    (ref) => !dependencies.has(key(ref.type, ref.name)) && !inFile.has(key(ref.type, ref.name))
  );
  const missing: AssetRef[] = [];
  await Promise.all(
    toCheck.map(async (ref) => {
      let found: Json | undefined;
      try {
        found =
          ref.type === 'SemanticModel'
            ? await client.findSemanticModel(ref.name)
            : await client.findAsset(tableauType(ref.type), ref.name);
      } catch (e) {
        if (!isAccessDenied(e)) {
          throw e;
        }
        // Can't see it: as good as missing.
        debug(`Referenced ${ref.type} ${ref.name}: no access (${describeError(e)})`);
      }
      if (typeof found?.id === 'string') {
        ids.set(key(ref.type, ref.name), found.id);
        debug(`Referenced ${ref.type} ${ref.name}: found in the target (${found.id})`);
      } else {
        missing.push(ref);
        debug(`Referenced ${ref.type} ${ref.name}: missing from the target`);
      }
    })
  );
  if (missing.length > 0) {
    // In the file's order, whatever order the lookups finished in.
    const order = new Map(toCheck.map((r, i) => [key(r.type, r.name), i]));
    const list = missing
      .sort((a, b) => (order.get(key(a.type, a.name)) ?? 0) - (order.get(key(b.type, b.name)) ?? 0))
      .map((r) => `  - ${r.type} ${r.name}`)
      .join('\n');
    throw messages.createError('error.MissingReferencedAssets', [list]);
  }
  return ids;
}

/**
 * Fails, listing them all, if a Data 360 table the file's semantic models read is missing from the target.
 * A table the user can't read is only warned about: some users who may save a model can't read DLO
 * metadata (the lookup answers INTERNAL_ERROR), and the save itself still checks. Any other failure stops
 * the import.
 */
async function checkDataObjects(
  client: TableauClient,
  assets: BundleAsset[],
  log: (message: string) => void,
  debug: DebugLog
): Promise<void> {
  const tables = new Map<string, DataObjectRef>();
  for (const asset of assets) {
    if (asset.type === 'SemanticModel') {
      semanticModelDataObjects(asset.definition).forEach((t) => tables.set(key(t.type, t.name), t));
    }
  }
  const missing: DataObjectRef[] = [];
  const unchecked: DataObjectRef[] = [];
  await Promise.all(
    [...tables.values()].map(async (table) => {
      try {
        const found = Boolean(await client.findDataObject(table.type, table.name));
        debug(`${DATA_OBJECT_LABEL[table.type]} ${table.name}: ${found ? 'found' : 'missing'}`);
        if (!found) {
          missing.push(table);
        }
      } catch (e) {
        debug(`${DATA_OBJECT_LABEL[table.type]} ${table.name}: lookup failed: ${describeError(e)}`);
        if (!isAccessDenied(e) && errorCodeOf(e) !== 'INTERNAL_ERROR') {
          throw messages.createError(
            'error.DataObjectLookupFailed',
            [DATA_OBJECT_LABEL[table.type], table.name],
            [],
            toError(e)
          );
        }
        unchecked.push(table);
      }
    })
  );

  const list = (refs: DataObjectRef[]): string =>
    refs.map((t) => `  - ${DATA_OBJECT_LABEL[t.type]} ${t.name}`).join('\n');
  if (unchecked.length > 0) {
    log(
      `Warning: couldn't check these Data 360 tables in the target org (you may not have read access):\n${list(
        unchecked
      )}`
    );
  }
  if (missing.length > 0) {
    throw messages.createError('error.MissingDataObjects', [list(missing)]);
  }
}

/**
 * A model outside the default dataspace carries the dataspace prefix in its API name
 * ({namespace}__{prefix}_{name}), and the names of the DMOs it reads carry it too. Names aren't rewritten,
 * so the target org needs a dataspace with the same name and the same prefix.
 */
async function checkDataspaces(client: TableauClient, assets: BundleAsset[], debug: DebugLog): Promise<void> {
  const byDataspace = new Map<string, string[]>();
  for (const asset of assets) {
    const dataspace: unknown = asset.definition.dataspace;
    if (asset.type === 'SemanticModel' && typeof dataspace === 'string' && dataspace && dataspace !== 'default') {
      byDataspace.set(dataspace, [...(byDataspace.get(dataspace) ?? []), asset.name]);
    }
  }
  const problems = await Promise.all(
    [...byDataspace].map(async ([dataspace, models]) => {
      const found = await client.findDataSpace(dataspace);
      if (!found) {
        debug(`Dataspace ${dataspace}: not found`);
        return `  - Dataspace ${dataspace} doesn't exist (used by ${models.join(', ')})`;
      }
      const prefix = typeof found.prefix === 'string' ? found.prefix : '';
      debug(`Dataspace ${dataspace}: found, prefix "${prefix}"`);
      // The prefix follows the namespace, if any: {namespace}__{prefix}_{name}.
      const misnamed = models.filter((name) => !name.replace(/^.*__/, '').startsWith(`${prefix}_`));
      return prefix && misnamed.length > 0
        ? `  - Dataspace ${dataspace} has prefix "${prefix}", which doesn't match ${misnamed.join(', ')}`
        : undefined;
    })
  );
  const list = problems.filter(Boolean).join('\n');
  if (list) {
    throw messages.createError('error.DataspaceMismatch', [list]);
  }
}

const DATA_OBJECT_LABEL: Record<DataObjectRef['type'], string> = { Dlo: 'DLO', Dmo: 'DMO', Cio: 'Calculated insight' };

/**
 * The asset with a definition free of what belongs to the source org (ids, dates, its workspace), for every
 * type: a semantic model's payload carries the source org's id and lastModifiedDate too.
 */
function withoutSourceFields(asset: BundleAsset): BundleAsset {
  return { ...asset, definition: stripSourceFields(asset.type, asset.definition) };
}

/** Points the definition's references at target-org records. Returns a copy. */
export function remap(asset: BundleAsset, ids: Map<string, string>, workspace: Json): Json {
  const body: Json = structuredClone(asset.definition);
  const idOf = (type: Dependency['type'], name: string): string | undefined => ids.get(key(type, name));

  if (asset.type === 'SemanticModel') {
    // Base models are referenced by API name, so only the workspace changes.
    body.workspaceId = workspace.id;
    return body;
  }

  if (asset.type === 'Visualization') {
    body.workspace = { id: workspace.id, name: workspace.name };
    if (body.dataSource?.name) {
      body.dataSource.id = idOf('SemanticModel', body.dataSource.name);
    }
    return body;
  }

  body.workspaceIdOrApiName = workspace.name;
  for (const widget of Object.values((body.widgets ?? {}) as Record<string, Json>)) {
    const kind = widgetSourceType(widget);
    if (kind && widget.source?.name) {
      widget.source.id = idOf(kind, widget.source.name);
    }
    for (const token of Object.values((widget.dynamicTokens ?? {}) as Record<string, Json>)) {
      if (token.source?.name) {
        token.source.id = idOf('SemanticModel', token.source.name);
      }
    }
  }
  return body;
}

/** The target-org ids a remapped body points at, e.g. `workspace 1Ab..., dataSource Sales_SDM 0Fx...`. */
function describeReferences(asset: BundleAsset, body: Json): string {
  if (asset.type === 'SemanticModel') {
    return `workspaceId ${String(body.workspaceId)}`;
  }
  if (asset.type === 'Visualization') {
    return `workspace ${String(body.workspace?.id)}, dataSource ${String(body.dataSource?.name)} ${String(
      body.dataSource?.id
    )}`;
  }
  const refs = Object.entries((body.widgets ?? {}) as Record<string, Json>).flatMap(([name, widget]) => [
    ...(widget.source?.id ? [`widget ${name} -> ${String(widget.source.name)} ${String(widget.source.id)}`] : []),
    ...Object.entries((widget.dynamicTokens ?? {}) as Record<string, Json>)
      .filter(([, token]) => token.source?.id)
      .map(
        ([tokenName, token]) => `token ${name}.${tokenName} -> ${String(token.source.name)} ${String(token.source.id)}`
      ),
  ]);
  return [`workspace ${String(body.workspaceIdOrApiName)}`, ...refs].join(', ');
}

/** API names are unique ignoring case on the server, and a payload may spell one differently from the manifest. */
function key(type: string, name: string): string {
  return `${type}:${name.toLowerCase()}`;
}

/**
 * What a dashboard widget's `source` points at. Keyed on the widget type (lowercase in the API, e.g.
 * "visualization") because the input form of a source is just {id, name}.
 */
function widgetSourceType(widget: Json): Dependency['type'] | undefined {
  switch (String(widget.type).toLowerCase()) {
    case 'visualization':
      return 'Visualization';
    case 'filter':
    case 'parameter':
      return 'SemanticModel';
    default:
      return undefined;
  }
}

/**
 * Data Apps import only through the server's import API, which this plugin doesn't call yet (W-24880026).
 * A workspace that only references one counts too: it would be added as a reference.
 */
function assertNoDataApps(bundle: Bundle): void {
  const dataApps = [...bundle.assets, ...(bundle.workspace?.referenced ?? [])].filter((a) => a.type === 'DataApp');
  if (dataApps.length > 0) {
    throw messages.createError('error.DataAppImportUnsupported', [dataApps.map((a) => `  - ${a.name}`).join('\n')]);
  }
}

/** Data Apps are refused before any lookup or write, so this only narrows the type for the Connect calls. */
function tableauType(type: Exclude<AssetType, 'SemanticModel'>): TableauAssetType {
  if (type === 'DataApp') {
    throw new Error('Data Apps are not imported by this plugin');
  }
  return type;
}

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
import { Messages, SfError } from '@salesforce/core';
import { createNamedError } from './errors.js';
import { bundleFromExportZip, ExportZipError, isZip, readExportZip } from './exportZip.js';

/**
 * Bumped only when an older plugin would import a file wrongly. Optional fields that import doesn't need
 * (`workspace`, `sourceWorkspace`) don't change it: an older plugin ignores them.
 */
export const BUNDLE_FORMAT_VERSION = 1;

/** The assets served by the /tableau Connect resources. */
export type TableauAssetType = 'Visualization' | 'Dashboard';

export type AssetType = 'SemanticModel' | TableauAssetType;

Messages.importMessagesDirectoryFromMetaUrl(import.meta.url);
const messages = Messages.loadMessages('@salesforce/plugin-tableau-next', 'shared');

const ASSET_TYPES: readonly unknown[] = ['SemanticModel', 'Visualization', 'Dashboard'];

/** An asset by type and API name. */
export type AssetRef = { type: AssetType; name: string };

/** Something an asset needs to already exist in the target org, referenced by API name. */
export type Dependency = { type: 'SemanticModel' | 'Visualization'; name: string };

export type BundleAsset = {
  type: AssetType;
  /** Source-org record id, in files from older versions of the plugin. Informational only; never used in the target org. */
  sourceId?: string;
  name: string;
  label: string;
  sourceWorkspace?: string;
  dependencies: Dependency[];
  /** Connect input representation, ready for POST/PATCH (minus the destination workspace). */
  definition: Record<string, unknown>;
};

/** The export file. Assets are in import order (see importOrder): the asset asked for plus what was added with it. */
export type Bundle = {
  formatVersion: number;
  exportedAt: string;
  /** The org the file came from, in files from older versions of the plugin. The export zip doesn't name it. */
  source?: { orgId: string; instanceUrl: string; analyticsVersion: string };
  /** The version the assets were read at — the lower of the source and target org versions. */
  exportedAtVersion: string;
  /** Set when a workspace was exported: the assets are the ones it created. Import goes into --destination-workspace. */
  workspace?: {
    name: string;
    label: string;
    /**
     * What the workspace only references (usage type Referenced): created elsewhere, so not in the file. Import adds
     * each to the destination workspace as Referenced; it must already exist in the target org. Absent in files from
     * before this was read, which means none.
     */
    referenced?: AssetRef[];
  };
  assets: BundleAsset[];
};

/**
 * Reads an export file: the zip export writes (the metadata-export API's zip, as it is). The JSON files earlier
 * versions of the plugin wrote aren't read any more.
 */
export async function readBundle(path: string): Promise<Bundle> {
  return (await readBundleFile(path)).bundle;
}

/** Like readBundle, and also returns the file's bytes, so what is sent is exactly what was checked (one read). */
export async function readBundleFile(path: string): Promise<{ bundle: Bundle; bytes: Buffer }> {
  const unreadable = (e: unknown): SfError => {
    const cause = e instanceof Error ? e : new Error(String(e));
    return createNamedError(
      messages,
      'error.UnreadableExportFile',
      'InvalidExportFileError',
      [path, cause.message],
      cause
    );
  };
  let bytes: Buffer;
  try {
    bytes = await readFile(path);
  } catch (e) {
    throw unreadable(e);
  }
  if (!isZip(bytes)) {
    throw createNamedError(messages, 'error.NotAZip', 'InvalidExportFileError', [path]);
  }
  let parsed: unknown;
  try {
    parsed = bundleFromExportZip(await readExportZip(bytes));
  } catch (e) {
    if (e instanceof ExportZipError) {
      throw messages.createError('error.InvalidExportFile', [path, e.message], [], e);
    }
    throw unreadable(e);
  }
  assertBundle(parsed, path);
  return { bundle: parsed, bytes };
}

/** Throws InvalidExportFile naming the first thing wrong; afterwards `value` is known to be a Bundle. */
export function assertBundle(value: unknown, path: string): asserts value is Bundle {
  const problem = bundleProblem(value);
  if (problem) {
    throw messages.createError('error.InvalidExportFile', [path, problem]);
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

/** Describes the first thing wrong with a parsed export file, or returns undefined if it is a valid Bundle. */
export function bundleProblem(value: unknown): string | undefined {
  if (!isRecord(value)) {
    return 'expected a JSON object';
  }
  if (value.formatVersion !== BUNDLE_FORMAT_VERSION) {
    return `expected formatVersion ${BUNDLE_FORMAT_VERSION}`;
  }
  if (!isNonEmptyString(value.exportedAtVersion)) {
    return 'missing exportedAtVersion';
  }
  if (!Array.isArray(value.assets) || value.assets.length === 0) {
    return 'missing assets';
  }
  const workspaceProblem = workspaceReferencedProblem(value.workspace);
  if (workspaceProblem) {
    return workspaceProblem;
  }
  for (const [i, asset] of value.assets.entries()) {
    const problem = assetProblem(asset);
    if (problem) {
      return `assets[${i}]: ${problem}`;
    }
  }
  return undefined;
}

function workspaceReferencedProblem(workspace: unknown): string | undefined {
  if (!isRecord(workspace) || workspace.referenced === undefined) {
    return undefined;
  }
  const { referenced } = workspace;
  if (
    !Array.isArray(referenced) ||
    !referenced.every((r) => isRecord(r) && ASSET_TYPES.includes(r.type) && isNonEmptyString(r.name))
  ) {
    return 'workspace.referenced must list assets with a type and a name';
  }
  return undefined;
}

function assetProblem(asset: unknown): string | undefined {
  if (!isRecord(asset)) {
    return 'expected an object';
  }
  if (!ASSET_TYPES.includes(asset.type)) {
    return `unsupported type ${JSON.stringify(asset.type)}`;
  }
  if (!isNonEmptyString(asset.name)) {
    return 'missing name';
  }
  if (!isRecord(asset.definition)) {
    return 'missing definition';
  }
  if (
    !Array.isArray(asset.dependencies) ||
    !asset.dependencies.every(
      (d) => isRecord(d) && (d.type === 'SemanticModel' || d.type === 'Visualization') && isNonEmptyString(d.name)
    )
  ) {
    return 'invalid dependencies';
  }
  return undefined;
}

/** What the target org must already have: every dependency not shipped in the same file, without repeats. */
export function externalDependencies(assets: BundleAsset[]): Dependency[] {
  // API names are unique ignoring case on the server.
  const key = (d: { type: string; name: string }): string => `${d.type}:${d.name.toLowerCase()}`;
  const inFile = new Set(assets.map(key));
  const result = new Map<string, Dependency>();
  for (const dep of assets.flatMap((a) => a.dependencies)) {
    if (!inFile.has(key(dep))) {
      result.set(key(dep), dep);
    }
  }
  return [...result.values()];
}

/**
 * What the target org must already have for the file to import: the dependencies of its assets that aren't in
 * the file, and what the workspace only references. Without repeats (API names are unique ignoring case).
 */
export function requiredInTarget(bundle: Pick<Bundle, 'assets' | 'workspace'>): AssetRef[] {
  const key = (r: AssetRef): string => `${r.type}:${r.name.toLowerCase()}`;
  const result = new Map<string, AssetRef>();
  for (const ref of [...externalDependencies(bundle.assets), ...(bundle.workspace?.referenced ?? [])]) {
    if (!result.has(key(ref))) {
      result.set(key(ref), { type: ref.type, name: ref.name });
    }
  }
  return [...result.values()];
}

/**
 * Semantic models, then visualizations, then dashboards, so whatever an asset points at is saved before it.
 * An extension model comes after the base models it extends, when they are in the same file.
 */
export function importOrder(assets: BundleAsset[]): BundleAsset[] {
  const rank: Record<AssetType, number> = { SemanticModel: 0, Visualization: 1, Dashboard: 2 };
  const sorted = [...assets].sort((a, b) => rank[a.type] - rank[b.type]);
  const models = sorted.filter((a) => a.type === 'SemanticModel');
  return [...modelsBaseFirst(models), ...sorted.filter((a) => a.type !== 'SemanticModel')];
}

function modelsBaseFirst(models: BundleAsset[]): BundleAsset[] {
  const lower = (name: string): string => name.toLowerCase();
  const inFile = new Set(models.map((m) => lower(m.name)));
  const placed = new Set<string>();
  const result: BundleAsset[] = [];
  let left = models;
  while (left.length > 0) {
    const ready = left.filter((m) =>
      m.dependencies.every((d) => d.type !== 'SemanticModel' || !inFile.has(lower(d.name)) || placed.has(lower(d.name)))
    );
    // A cycle can't be created in the org; keep the rest in file order rather than loop forever.
    const next = ready.length > 0 ? ready : left;
    next.forEach((m) => placed.add(lower(m.name)));
    result.push(...next);
    left = left.filter((m) => !placed.has(lower(m.name)));
  }
  return result;
}

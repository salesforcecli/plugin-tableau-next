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
import JSZip from 'jszip';
import type { AssetRef, AssetType, Bundle, BundleAsset, Dependency } from './bundle.js';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/*
 * The zip the metadata-export API returns (POST /app-assets/action/metadata-export, core release 264), which
 * export saves as it is and import reads:
 *
 *   manifest.json
 *   {workspaces,dashboards,visualizations,semanticModels}/<apiName>/payload.json   the create body
 *   {workspaces,dashboards,visualizations,semanticModels}/<apiName>/metadata.json  label and dependencies
 *
 * Nothing is extracted to disk: entries are read in memory, and only the ones the manifest names.
 */

/** The asset types, as the export zip names them. */
export type ZipAssetType = AssetType | 'Workspace';

export type ManifestAsset = { apiName: string; type: ZipAssetType; path: string; requested: boolean };

export type Manifest = {
  exportVersion: string;
  exportedDate: string;
  includeDependencies: boolean;
  assets: ManifestAsset[];
};

export type ZipDependency = { apiName: string; type: ZipAssetType; assetUsageType?: string | null };

export type AssetMetadata = {
  exportVersion?: string;
  apiName: string;
  type: ZipAssetType;
  label?: string;
  dependencies: ZipDependency[];
};

export type ZipEntry = { manifest: ManifestAsset; metadata: AssetMetadata; payload: Record<string, unknown> };

export type ExportZip = { manifest: Manifest; entries: ZipEntry[] };

/** A problem with the zip's content, worded to follow "<file> is not a valid tableau-next export file: ". */
export class ExportZipError extends Error {
  public constructor(message: string, cause?: unknown) {
    super(message, { cause });
    this.name = 'ExportZipError';
  }
}

export const MANIFEST_ENTRY = 'manifest.json';

const FOLDER: Record<ZipAssetType, string> = {
  Workspace: 'workspaces',
  Dashboard: 'dashboards',
  Visualization: 'visualizations',
  SemanticModel: 'semanticModels',
};

const ZIP_ASSET_TYPES: readonly unknown[] = Object.keys(FOLDER);

/** Same rule as the server: a letter, then letters, digits or single underscores. */
const API_NAME = /^[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)*$/;

/** The server always writes two patch digits; "68.7" would be ambiguous. */
const EXPORT_VERSION = /^\d+\.\d{2}$/;

/**
 * Limits on what a zip may hold, so a crafted file can't exhaust memory. The server's limit is 200 assets.
 * Entries are inflated as a stream and counted as they come, so a size the zip header understates doesn't help.
 */
export const ZIP_LIMITS = {
  maxEntries: 1000,
  maxEntryBytes: 50 * 1024 * 1024,
  maxTotalBytes: 200 * 1024 * 1024,
};

/** Whether the bytes start like a zip (a local file header). */
export function isZip(bytes: Buffer): boolean {
  return bytes.length >= 4 && bytes.readUInt32LE(0) === 0x04034b50;
}

/** Where the server puts an asset in the zip. */
export function zipPath(type: ZipAssetType, apiName: string): string {
  return `${FOLDER[type]}/${apiName}/`;
}

/** export_<yyyyMMdd'T'HHmmss'Z'>.zip, the server's name for the file, from the manifest's exportedDate. */
export function exportZipFileName(exportedDate: string): string {
  const date = new Date(exportedDate);
  const iso = Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
  return `export_${iso.slice(0, 19).replace(/[-:]/g, '')}Z.zip`;
}

/** Reads and checks the server's zip. Throws ExportZipError naming the first problem. */
export async function readExportZip(bytes: Buffer): Promise<ExportZip> {
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(bytes);
  } catch (e) {
    throw new ExportZipError(`not a readable zip (${e instanceof Error ? e.message : String(e)})`, e);
  }
  const files = Object.values(zip.files).filter((f) => !f.dir);
  if (files.length > ZIP_LIMITS.maxEntries) {
    throw new ExportZipError(`more than ${ZIP_LIMITS.maxEntries} entries`);
  }
  const budget = { left: ZIP_LIMITS.maxTotalBytes };
  const manifest = manifestProblemOrValue(await readJson(zip, MANIFEST_ENTRY, budget));

  const entries: ZipEntry[] = [];
  for (const asset of manifest.assets) {
    // Sequential: keeps the size budget meaningful and the error deterministic.
    // eslint-disable-next-line no-await-in-loop
    const metadata = metadataProblemOrValue(await readJson(zip, `${asset.path}metadata.json`, budget), asset);
    // eslint-disable-next-line no-await-in-loop
    const payload = await readJson(zip, `${asset.path}payload.json`, budget);
    if (!isRecord(payload)) {
      throw new ExportZipError(`${asset.path}payload.json is not a JSON object`);
    }
    entries.push({ manifest: asset, metadata, payload });
  }
  return { manifest, entries };
}

/**
 * The import model of a zip: one BundleAsset per dashboard, visualization and semantic model, in manifest
 * order (import sorts them), and the workspace if one was exported. The payload is the server's create body as is; import strips
 * what belongs to the source org when it writes.
 */
export function bundleFromExportZip({ manifest, entries }: ExportZip): Bundle {
  const inFile = new Map(entries.map(({ manifest: a }) => [identity(a.type, a.apiName), a.apiName]));
  let workspace: Bundle['workspace'];
  const assets: BundleAsset[] = [];
  const referenced = workspaceReferences(entries, inFile);
  for (const { manifest: asset, metadata, payload } of entries) {
    const label = typeof metadata.label === 'string' && metadata.label ? metadata.label : asset.apiName;
    if (asset.type === 'Workspace') {
      // A workspace export: the file holds what it created, and import puts them into --destination-workspace.
      workspace ??= { name: asset.apiName, label, ...(referenced.length > 0 ? { referenced } : {}) };
      continue;
    }
    const sourceWorkspace =
      asset.type === 'Visualization'
        ? (payload.workspace as { name?: unknown } | undefined)?.name
        : asset.type === 'Dashboard'
        ? payload.workspaceIdOrApiName
        : undefined;
    // Import checks only the dependency types it links; a dashboard's workspace, for one, isn't one of them.
    // A dependency in the file goes by the manifest's name: import matches names exactly, the org doesn't.
    const dependencies = metadata.dependencies.flatMap((d): Dependency[] =>
      d.type === 'SemanticModel' || d.type === 'Visualization'
        ? [{ type: d.type, name: inFile.get(identity(d.type, d.apiName)) ?? d.apiName }]
        : []
    );
    assets.push({
      type: asset.type,
      name: asset.apiName,
      label,
      ...(typeof sourceWorkspace === 'string' && sourceWorkspace ? { sourceWorkspace } : {}),
      dependencies,
      definition: payload,
    });
  }
  return {
    formatVersion: 1,
    exportedAt: manifest.exportedDate,
    exportedAtVersion: manifest.exportVersion,
    ...(workspace ? { workspace } : {}),
    assets,
  };
}

/**
 * What the workspace only references, from its metadata: the dependencies with usage type Referenced, of the types
 * import can add. Without repeats, and without any that is also in the file (those are created in the target
 * workspace). The server's export leaves these assets out, so the workspace's metadata is the only place that
 * names them.
 */
function workspaceReferences(entries: ZipEntry[], inFile: Map<string, string>): AssetRef[] {
  const seen = new Set<string>();
  const result: AssetRef[] = [];
  for (const { manifest: asset, metadata } of entries) {
    if (asset.type !== 'Workspace') {
      continue;
    }
    for (const d of metadata.dependencies) {
      const id = identity(d.type, d.apiName);
      if (d.assetUsageType === 'Referenced' && d.type !== 'Workspace' && !inFile.has(id) && !seen.has(id)) {
        seen.add(id);
        result.push({ type: d.type, name: d.apiName });
      }
    }
  }
  return result;
}

async function readJson(zip: JSZip, name: string, budget: { left: number }): Promise<unknown> {
  const file = zip.file(name);
  if (!file) {
    throw new ExportZipError(`missing ${name}`);
  }
  // The declared size, a cheap early check; inflate enforces the limit on the actual bytes.
  // _data is jszip-private: if a jszip release drops it, this check is skipped, not the limit.
  // eslint-disable-next-line no-underscore-dangle
  const declared = (file as unknown as { _data?: { uncompressedSize?: unknown } })._data?.uncompressedSize;
  if (typeof declared === 'number' && (declared > ZIP_LIMITS.maxEntryBytes || declared > budget.left)) {
    throw new ExportZipError(`${name} is too large`);
  }
  let text: string;
  try {
    const content = await inflate(file, name, Math.min(ZIP_LIMITS.maxEntryBytes, budget.left));
    budget.left -= content.length;
    text = content.toString('utf8');
  } catch (e) {
    if (e instanceof ExportZipError) {
      throw e;
    }
    throw new ExportZipError(`${name} can't be read (${e instanceof Error ? e.message : String(e)})`, e);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch (e) {
    throw new ExportZipError(`${name} is not valid JSON`, e);
  }
}

/** An asset's identity, without case, as the org and the server compare API names. */
function identity(type: string, apiName: string): string {
  return `${type}:${apiName.toLowerCase()}`;
}

/**
 * Inflates an entry, stopping as soon as it goes over `limit` bytes. jszip only compares the inflated length
 * with the declared one once it has inflated everything, so reading the whole entry first wouldn't stop a
 * zip bomb.
 */
async function inflate(file: JSZip.JSZipObject, name: string, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const stream = file.nodeStream('nodebuffer');
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const settle = (finish: () => void): void => {
      if (!settled) {
        settled = true;
        finish();
      }
    };
    stream.on('data', (chunk: Buffer) => {
      if (settled) {
        return;
      }
      total += chunk.length;
      if (total > limit) {
        // Stop reading: a paused stream no longer asks jszip for more data.
        stream.pause();
        stream.removeAllListeners('data');
        chunks.length = 0;
        settle(() => reject(new ExportZipError(`${name} is too large`)));
        return;
      }
      chunks.push(chunk);
    });
    stream.on('error', (e: unknown) => settle(() => reject(e instanceof Error ? e : new Error(String(e)))));
    stream.on('end', () => settle(() => resolve(Buffer.concat(chunks, total))));
  });
}

function manifestProblemOrValue(value: unknown): Manifest {
  if (!isRecord(value)) {
    throw new ExportZipError(`${MANIFEST_ENTRY} is not a JSON object`);
  }
  if (typeof value.exportVersion !== 'string' || !EXPORT_VERSION.test(value.exportVersion)) {
    throw new ExportZipError(
      `${MANIFEST_ENTRY} has exportVersion ${JSON.stringify(value.exportVersion)}, not <release>.<two-digit patch>`
    );
  }
  if (!Array.isArray(value.assets) || value.assets.length === 0) {
    throw new ExportZipError(`${MANIFEST_ENTRY} lists no assets`);
  }
  const seen = new Set<string>();
  const assets = value.assets.map((asset: unknown, i): ManifestAsset => {
    const where = `${MANIFEST_ENTRY} assets[${i}]`;
    if (!isRecord(asset) || !ZIP_ASSET_TYPES.includes(asset.type)) {
      throw new ExportZipError(
        `${where} has an unsupported type ${JSON.stringify(isRecord(asset) ? asset.type : asset)}`
      );
    }
    if (typeof asset.apiName !== 'string' || !API_NAME.test(asset.apiName)) {
      throw new ExportZipError(`${where} has an invalid apiName ${JSON.stringify(asset.apiName)}`);
    }
    const type = asset.type as ZipAssetType;
    // The path is where the entry's files are read from, so it must be exactly the server's.
    const path = zipPath(type, asset.apiName);
    if (asset.path !== path) {
      throw new ExportZipError(`${where} has path ${JSON.stringify(asset.path)}, expected "${path}"`);
    }
    const id = identity(type, asset.apiName);
    if (seen.has(id)) {
      throw new ExportZipError(`${MANIFEST_ENTRY} lists ${type} ${asset.apiName} twice`);
    }
    seen.add(id);
    return { apiName: asset.apiName, type, path, requested: asset.requested === true };
  });
  return {
    exportVersion: value.exportVersion,
    exportedDate: typeof value.exportedDate === 'string' ? value.exportedDate : '',
    includeDependencies: value.includeDependencies === true,
    assets,
  };
}

function metadataProblemOrValue(value: unknown, asset: ManifestAsset): AssetMetadata {
  const name = `${asset.path}metadata.json`;
  if (!isRecord(value)) {
    throw new ExportZipError(`${name} is not a JSON object`);
  }
  if (value.type !== asset.type || typeof value.apiName !== 'string' || value.apiName !== asset.apiName) {
    throw new ExportZipError(`${name} is for ${String(value.type)} ${String(value.apiName)}, not the manifest's asset`);
  }
  const dependencies = value.dependencies ?? [];
  if (
    !Array.isArray(dependencies) ||
    !dependencies.every(
      (d) => isRecord(d) && ZIP_ASSET_TYPES.includes(d.type) && typeof d.apiName === 'string' && d.apiName
    )
  ) {
    throw new ExportZipError(`${name} has invalid dependencies`);
  }
  return {
    ...(typeof value.exportVersion === 'string' ? { exportVersion: value.exportVersion } : {}),
    apiName: value.apiName,
    type: asset.type,
    ...(typeof value.label === 'string' ? { label: value.label } : {}),
    dependencies: dependencies as ZipDependency[],
  };
}

/**
 * A zip for the import API from a file of an earlier plugin version (JSON): the layout the server writes and
 * `readExportZip` reads. The workspace isn't written: import always goes to --destination-workspace.
 */
export async function writeExportZip(bundle: Bundle): Promise<Buffer> {
  const zip = new JSZip();
  const version = bundle.exportedAtVersion;
  const manifestAssets: ManifestAsset[] = bundle.assets.map((a) => ({
    apiName: a.name,
    type: a.type,
    path: zipPath(a.type, a.name),
    requested: true,
  }));
  const manifest: Manifest = {
    exportVersion: version,
    exportedDate: bundle.exportedAt,
    includeDependencies: true,
    assets: manifestAssets,
  };
  zip.file(MANIFEST_ENTRY, JSON.stringify(manifest, null, 2));
  for (const asset of bundle.assets) {
    const path = zipPath(asset.type, asset.name);
    const metadata: AssetMetadata = {
      exportVersion: version,
      apiName: asset.name,
      type: asset.type,
      label: asset.label,
      dependencies: asset.dependencies.map((d) => ({ apiName: d.name, type: d.type })),
    };
    zip.file(`${path}metadata.json`, JSON.stringify(metadata, null, 2));
    zip.file(`${path}payload.json`, JSON.stringify(asset.definition, null, 2));
  }
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

/**
 * The number of entries and the size they inflate to, from the zip's own headers, for the import API's limits.
 * `uncompressedBytes` is undefined if jszip no longer exposes the sizes (the server checks it anyway).
 */
export async function inspectZip(bytes: Buffer): Promise<{ entries: number; uncompressedBytes?: number }> {
  const zip = await JSZip.loadAsync(bytes);
  const files = Object.values(zip.files).filter((f) => !f.dir);
  let total: number | undefined = 0;
  for (const file of files) {
    // eslint-disable-next-line no-underscore-dangle
    const size = (file as unknown as { _data?: { uncompressedSize?: unknown } })._data?.uncompressedSize;
    total = typeof size === 'number' && total !== undefined ? total + size : undefined;
  }
  return { entries: files.length, ...(total === undefined ? {} : { uncompressedBytes: total }) };
}

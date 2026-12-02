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
import { ZipAssetType, zipPath } from '../../src/shared/exportZip.js';

/** One asset in a test zip, shaped like what AppAssetMetadataExportResource writes. */
export type ZipAssetSpec = {
  type: ZipAssetType;
  apiName: string;
  /** Default: true for the first asset, false for the rest. */
  requested?: boolean;
  label?: string;
  /** [type, apiName, assetUsageType?] */
  deps?: Array<[ZipAssetType, string, ('Created' | 'Referenced' | null)?]>;
  /** The payload.json body. Default: { name, label }. */
  payload?: Record<string, unknown>;
};

export type ZipOptions = {
  exportVersion?: string;
  exportedDate?: string;
  includeDependencies?: boolean;
  /** Changes the manifest object just before it is written, to build broken zips. */
  mutateManifest?: (manifest: Record<string, unknown>) => void;
  /** Extra or replacement raw entries, by path, to build broken zips. A null value removes the entry. */
  files?: Record<string, string | Buffer | null>;
};

/** Builds a zip like the metadata-export API returns. */
export async function buildServerZip(assets: ZipAssetSpec[], options: ZipOptions = {}): Promise<Buffer> {
  const exportVersion = options.exportVersion ?? '68.00';
  const manifest: Record<string, unknown> = {
    exportVersion,
    exportedDate: options.exportedDate ?? '2026-10-08T22:15:00Z',
    includeDependencies: options.includeDependencies ?? false,
    assets: assets.map((a, i) => ({
      apiName: a.apiName,
      type: a.type,
      path: zipPath(a.type, a.apiName),
      requested: a.requested ?? i === 0,
    })),
  };
  options.mutateManifest?.(manifest);
  const entries: Record<string, string | Buffer | null> = { 'manifest.json': JSON.stringify(manifest, null, 2) };
  for (const a of assets) {
    const label = a.label ?? `${a.apiName} label`;
    const path = zipPath(a.type, a.apiName);
    entries[`${path}payload.json`] = JSON.stringify(a.payload ?? { name: a.apiName, label });
    entries[`${path}metadata.json`] = JSON.stringify({
      exportVersion,
      apiName: a.apiName,
      type: a.type,
      label,
      dependencies: (a.deps ?? []).map(([type, apiName, assetUsageType]) => ({
        apiName,
        type,
        assetUsageType: assetUsageType ?? null,
      })),
      sourceLockStatus: null,
      tags: [],
    });
  }
  Object.assign(entries, options.files ?? {});
  const zip = new JSZip();
  for (const [name, content] of Object.entries(entries)) {
    if (content !== null) zip.file(name, content);
  }
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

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
import { Connection, Messages } from '@salesforce/core';
import { AssetType, TableauAssetType } from './bundle.js';
import { DebugLog, debugLog } from './debug.js';
import { decodeHtmlEntities } from './convert.js';
import { ExportApiError, ExportRequest, UNEXPECTED_RESPONSE } from './metadataExport.js';
import { DataObjectType } from './sdmConvert.js';
import { AnalyticsVersion, apiVersionFor, parseReleaseName } from './version.js';

Messages.importMessagesDirectoryFromMetaUrl(import.meta.url);
const sharedMessages = Messages.loadMessages('@salesforce/plugin-tableau-next', 'shared');

const PLURAL: Record<TableauAssetType, string> = { Visualization: 'visualizations', Dashboard: 'dashboards' };

/** The `assetType` the workspace assets API names each type by. */
const WORKSPACE_ASSET_TYPE: Record<AssetType, string> = {
  Dashboard: 'AnalyticsDashboard',
  Visualization: 'AnalyticsVisualization',
  SemanticModel: 'SemanticModel',
};

type Json = Record<string, unknown>;

type Request = Parameters<Connection['request']>[0];

const DATA_OBJECT_PATH: Record<DataObjectType, string> = {
  Dlo: 'data-lake-objects',
  Dmo: 'data-model-objects',
  Cio: 'calculated-insights',
};

/**
 * Query of a semantic model write. Unmapped fields and external definitions are allowed, like the Data Kit
 * deploy. The model's own allowUnmapped is set by this query, not by the body, so it is taken from the body:
 * `false` is kept, and `true` is used when the file doesn't say (files from before the export carried it).
 */
function semanticWriteQuery(body: Json): string {
  return `allowUnmapped=${body.allowUnmapped === false ? 'false' : 'true'}&allowExternalDefinitions=true`;
}

/** The metadata-export API (release 264 or later), relative to the versioned REST base. */
const METADATA_EXPORT_PATH = '/app-assets/action/metadata-export';

/** Thin wrapper over the Tableau Next Connect REST API for one org. */
export class TableauClient {
  public constructor(private readonly connection: Connection, private readonly debug: DebugLog = debugLog('api')) {}

  public get orgId(): string {
    return this.connection.getAuthInfoFields().orgId ?? '';
  }

  public get instanceUrl(): string {
    return this.connection.instanceUrl;
  }

  /** The username, to name the org in messages; the org id if the connection has none. */
  public get username(): string {
    return this.connection.getUsername() ?? this.orgId;
  }

  /**
   * The org's analytics version including the patch (e.g. 68.07), from the core build in
   * `/releaseVersion.jsp` (264.7.x → 68.07). `/services/data` only reports the release (68.0), which isn't
   * enough: two orgs on the same release can be on different patches.
   *
   * Interim: `/tableau/data-assets/version` is the intended source, but on one instance it returned 68.07,
   * 68.0 or 67.0 for the same request on the same build, while releaseVersion.jsp was steady.
   */
  public async getAnalyticsVersion(): Promise<AnalyticsVersion> {
    // Absolute URL: jsforce would put /services/data/vXX.0 in front of a relative one.
    const page = await this.request<string>({ method: 'GET', url: `${this.instanceUrl}/releaseVersion.jsp` });
    return parseReleaseName(String(page));
  }

  /** GET a dashboard or visualization, pinned to `version` when given (the downgrade happens server-side). */
  public async getAsset(type: TableauAssetType, idOrApiName: string, version?: AnalyticsVersion): Promise<Json> {
    return this.request<Json>(this.assetUrl(type, idOrApiName, version));
  }

  /** Like getAsset, but returns undefined when the asset doesn't exist. */
  public async findAsset(type: TableauAssetType, apiName: string): Promise<Json | undefined> {
    return orUndefined(() => this.getAsset(type, apiName));
  }

  public async createAsset(type: TableauAssetType, body: Json, version: AnalyticsVersion): Promise<Json> {
    return this.request<Json>({
      method: 'POST',
      url: `${this.base(version)}/tableau/${PLURAL[type]}?minorVersion=${version.patch}`,
      body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json' },
    });
  }

  public async updateAsset(
    type: TableauAssetType,
    apiName: string,
    body: Json,
    version: AnalyticsVersion
  ): Promise<Json> {
    return this.request<Json>({
      method: 'PATCH',
      url: this.assetUrl(type, apiName, version),
      body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json' },
    });
  }

  /**
   * One call to the metadata-export API (see metadataExport.ts). `apiVersion` is the source org's version: it
   * picks the REST version, which must be one that has the endpoint; `request.targetVersion` picks the read.
   * Resolves to the zip's bytes. Rejects with an ExportApiError, so callers can tell a closed gate from a
   * missing asset.
   *
   * jsforce decodes every response body as UTF-8 by default, which would corrupt the zip. Read as latin1,
   * each byte becomes one character, so the bytes come back unchanged. Errors are still JSON, and jsforce
   * still parses them (and still refreshes the session and retries as for any call).
   */
  public async exportMetadata(request: ExportRequest, apiVersion: AnalyticsVersion): Promise<Buffer> {
    let body: unknown;
    try {
      body = await this.request<unknown>(
        {
          method: 'POST',
          url: `${this.base(apiVersion)}${METADATA_EXPORT_PATH}`,
          body: JSON.stringify(request),
          headers: { 'Content-Type': 'application/json', Accept: 'application/zip, application/json' },
        },
        { encoding: 'latin1' }
      );
    } catch (e) {
      throw ExportApiError.from(e, true);
    }
    if (typeof body !== 'string') {
      // A JSON body where the zip should be: an older build of the endpoint, or a proxy page.
      throw new ExportApiError(UNEXPECTED_RESPONSE, 'The export API did not return a zip file.');
    }
    return Buffer.from(body, 'latin1');
  }

  public async findWorkspace(idOrApiName: string): Promise<Json | undefined> {
    return orUndefined(() =>
      this.request<Json>(`${this.base()}/tableau/workspaces/${encodeURIComponent(idOrApiName)}`)
    );
  }

  /**
   * Every asset of a workspace, by id, with how the workspace uses it ('Created' or 'Referenced'). One call: the
   * list has no paging and no filter.
   */
  public async getWorkspaceAssets(idOrApiName: string): Promise<Map<string, string>> {
    const page = await this.request<{ workspaceAssets?: Array<{ assetId?: string; assetUsageType?: string }> }>(
      `${this.base()}/tableau/workspaces/${encodeURIComponent(idOrApiName)}/assets`
    );
    const assets = new Map<string, string>();
    for (const a of page.workspaceAssets ?? []) {
      if (typeof a.assetId === 'string') {
        assets.set(a.assetId, a.assetUsageType ?? '');
      }
    }
    return assets;
  }

  /** Ids of the assets created in a workspace (not those it only references from another workspace). */
  public async getCreatedAssetIds(idOrApiName: string): Promise<Set<string>> {
    const assets = await this.getWorkspaceAssets(idOrApiName);
    return new Set([...assets].filter(([, usage]) => usage === 'Created').map(([id]) => id));
  }

  /**
   * Adds an asset that already exists to a workspace as Referenced. Answers 304 (DUPLICATE_VALUE) if the workspace
   * already has the asset, in either usage; resolves to false then, true when it was added. The resource doesn't take `minorVersion`, so none is sent.
   */
  public async addReferencedAsset(workspaceIdOrApiName: string, type: AssetType, assetId: string): Promise<boolean> {
    const body = await this.request<unknown>({
      method: 'POST',
      url: `${this.base()}/tableau/workspaces/${encodeURIComponent(workspaceIdOrApiName)}/assets`,
      body: JSON.stringify({ assetId, assetType: WORKSPACE_ASSET_TYPE[type], assetUsageType: 'Referenced' }),
      headers: { 'Content-Type': 'application/json' },
    });
    // A 304 has no body: the workspace already had it.
    return typeof body === 'object' && body !== null;
  }

  public async findSemanticModel(apiName: string): Promise<Json | undefined> {
    return orUndefined(() => this.request<Json>(`${this.base()}/ssot/semantic/models/${encodeURIComponent(apiName)}`));
  }

  /** Unmapped fields and external definitions are allowed; allowUnmapped follows the body (see semanticWriteQuery). */
  public async createSemanticModel(body: Json, version?: AnalyticsVersion): Promise<Json> {
    return this.request<Json>({
      method: 'POST',
      url: `${this.base(version)}/ssot/semantic/models?${semanticWriteQuery(body)}`,
      body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json' },
    });
  }

  /** Full-body PUT, as the Data Kit deploy does: replaces the structure too (PATCH only changes metadata). */
  public async updateSemanticModel(apiName: string, body: Json, version?: AnalyticsVersion): Promise<Json> {
    return this.request<Json>({
      method: 'PUT',
      url: `${this.semanticModelUrl(apiName, version)}?${semanticWriteQuery(body)}`,
      body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json' },
    });
  }

  public async findDataSpace(name: string): Promise<Json | undefined> {
    return orUndefined(() => this.request<Json>(`${this.base()}/ssot/data-spaces/${encodeURIComponent(name)}`));
  }

  /** A Data 360 table by developer name, or undefined when it doesn't exist. */
  public async findDataObject(type: DataObjectType, name: string): Promise<Json | undefined> {
    try {
      return await this.request<Json>(`${this.base()}/ssot/${DATA_OBJECT_PATH[type]}/${encodeURIComponent(name)}`);
    } catch (e) {
      // DMOs and calculated insights answer ITEM_NOT_FOUND; a missing DLO answers INVALID_INPUT.
      if (isNotFound(e) || (type === 'Dlo' && errorCodeOf(e) === 'INVALID_INPUT')) {
        return undefined;
      }
      throw e;
    }
  }

  /** Every call goes through here, so the debug log shows each one: method, path, size, time and outcome. */
  private async request<T>(req: Request, options?: { encoding?: BufferEncoding }): Promise<T> {
    const method = typeof req === 'string' ? 'GET' : req.method ?? 'GET';
    const path = (typeof req === 'string' ? req : req.url).replace(this.instanceUrl, '');
    const sent = typeof req !== 'string' && typeof req.body === 'string' ? `, sent ${req.body.length} bytes` : '';
    const start = Date.now();
    try {
      const result = await (options ? this.connection.request<T>(req, options) : this.connection.request<T>(req));
      this.debug(`${method} ${path}: ok in ${Date.now() - start} ms${sent}`);
      return result;
    } catch (e) {
      this.debug(`${method} ${path}: failed in ${Date.now() - start} ms${sent}: ${describeError(e)}`);
      throw e;
    }
  }

  private semanticModelUrl(apiName: string, version?: AnalyticsVersion): string {
    return `${this.base(version)}/ssot/semantic/models/${encodeURIComponent(apiName)}`;
  }

  private assetUrl(type: TableauAssetType, idOrApiName: string, version?: AnalyticsVersion): string {
    const query = version ? `?minorVersion=${version.patch}` : '';
    return `${this.base(version)}/tableau/${PLURAL[type]}/${encodeURIComponent(idOrApiName)}${query}`;
  }

  /** Pinned requests use that release's REST version; everything else uses the connection's version. */
  private base(version?: AnalyticsVersion): string {
    return `/services/data/v${version ? apiVersionFor(version) : this.connection.getApiVersion()}`;
  }
}

/** The call's result, or undefined when it fails with "not found". */
async function orUndefined<T>(call: () => Promise<T>): Promise<T | undefined> {
  try {
    return await call();
  } catch (e) {
    if (isNotFound(e)) {
      return undefined;
    }
    throw e;
  }
}

/**
 * Tableau resources answer a missing asset with RESOURCE_NOT_FOUND; the semantic layer uses
 * SEMANTIC_ENTITY_NOT_EXIST / ENTITY_NOT_FOUND. Anything else (auth, permissions, 5xx) is a real error.
 */
export function isNotFound(e: unknown): boolean {
  if (e === null || typeof e !== 'object') {
    return false;
  }
  const err = e as {
    errorCode?: string;
    name?: string;
    message?: string;
    statusCode?: number;
    // The semantic layer's code is only in the body: data.output.{errorName, errorCategory}.
    data?: { output?: { errorName?: string; errorCategory?: string } };
  };
  const signals = [err.errorCode, err.name, err.message, err.data?.output?.errorName, err.data?.output?.errorCategory]
    .filter(Boolean)
    .join(' ');
  return (
    err.statusCode === 404 || /RESOURCE_NOT_FOUND|NOT_FOUND|SEMANTIC_ENTITY_NOT_EXIST|ENTITY_NOT_FOUND/.test(signals)
  );
}

/** Code, HTTP status and message of a failed call, for the debug log. */
export function describeError(e: unknown): string {
  if (e === null || typeof e !== 'object') {
    return String(e);
  }
  const err = e as { errorCode?: unknown; name?: unknown; statusCode?: unknown; message?: unknown };
  const code = [err.errorCode ?? err.name, err.statusCode].filter((v) => v !== undefined && v !== '').join(' ');
  // On one line, and decoded: the semantic layer HTML-encodes its messages ("doesn&#39;t").
  const message =
    typeof err.message === 'string' ? decodeHtmlEntities(err.message).replace(/\s+/g, ' ').trim().slice(0, 300) : '';
  return [code, message].filter(Boolean).join(': ') || 'unknown error';
}

/** The error code of a jsforce error, if the rejection is one. */
export function errorCodeOf(e: unknown): string | undefined {
  if (e === null || typeof e !== 'object') {
    return undefined;
  }
  const code = (e as { errorCode?: unknown }).errorCode;
  return typeof code === 'string' ? code : undefined;
}

export function assertString(value: unknown, what: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw sharedMessages.createError('error.UnexpectedResponse', [what]);
  }
  return value;
}

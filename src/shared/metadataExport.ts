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
import { createNamedError } from './errors.js';
import { AssetType, isRecord } from './bundle.js';
import { ExportZip } from './exportZip.js';
import { decodeHtmlEntities } from './convert.js';

Messages.importMessagesDirectoryFromMetaUrl(import.meta.url);
const messages = Messages.loadMessages('@salesforce/plugin-tableau-next', 'exporter');

// The Connect payloads are large and version-dependent; only the parts we reshape are typed.
/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access */
type Json = Record<string, any>;

/**
 * The contract of POST /app-assets/action/metadata-export (core, release 264). One call exports the requested
 * assets at `targetVersion`, all or nothing, and with `includeDependencies` the assets they depend on too
 * (recursively; never what a workspace only references, which its metadata.json still lists). The answer is a
 * zip (see exportZip.ts); errors are still Connect JSON errors.
 */
export const MAX_ASSETS_PER_CALL = 200;

/** A workspace can be exported, but the file holds the assets it created rather than the workspace itself. */
export type ExportAssetType = AssetType | 'Workspace';

/** The asset types, as the export API names them. */
export const ASSET_TYPE = {
  SemanticModel: 'SemanticModel',
  Visualization: 'Visualization',
  Dashboard: 'Dashboard',
  Workspace: 'Workspace',
} as const satisfies Record<ExportAssetType, ExportAssetType>;

/** How a workspace uses a dependency: it created the asset, or only references one from another workspace. */
export const ASSET_USAGE = { Created: 'Created', Referenced: 'Referenced' } as const;

export type ExportRequest = {
  targetVersion?: string;
  includeDependencies?: boolean;
  /** Put each asset's tags in its metadata.json. Sent only when asked for, as an older server rejects a field it doesn't know. */
  includeTags?: boolean;
  assets: Array<{ apiName: string; type: ExportAssetType }>;
};

/** A rejected export call: the server's error code and message (HTML-decoded). */
export class ExportApiError extends Error {
  public constructor(public readonly errorCode: string | undefined, message: string, cause?: unknown) {
    super(message, { cause });
    this.name = 'ExportApiError';
  }

  /**
   * jsforce rejects with an Error whose errorCode and message come from the response body; there's no HTTP
   * status. A body with more than one error (the server adds DEBUG_STACK in some environments) comes as
   * MULTIPLE_API_ERRORS with the errors in `data`. The server writes service errors as
   * "Error Code: <code>\nMessage: <message>"; only the message is kept.
   *
   * `latin1`: the response was read as latin1 (to keep a zip's bytes), so a UTF-8 message is re-decoded.
   * Only when it looks like one: a message that didn't come from the body (a failed session refresh, a
   * network error) is kept as it is.
   */
  public static from(e: unknown, latin1 = false): ExportApiError {
    const outer = (e ?? {}) as { errorCode?: unknown; message?: unknown; data?: unknown };
    const inner =
      outer.errorCode === 'MULTIPLE_API_ERRORS' && Array.isArray(outer.data)
        ? (outer.data as unknown[]).find((d) => isRecord(d) && d.errorCode !== 'DEBUG_STACK')
        : undefined;
    const err = (inner ?? outer) as { errorCode?: unknown; message?: unknown };
    const code = typeof err.errorCode === 'string' ? err.errorCode : undefined;
    const raw = typeof err.message === 'string' && latin1 ? fromLatin1View(err.message) : err.message;
    const message =
      typeof raw === 'string' ? decodeHtmlEntities(raw).replace(SERVICE_ERROR_PREFIX, '').trim() : String(e);
    return new ExportApiError(code, message, e);
  }
}

/** Not a server code: what TableauClient.exportMetadata rejects with when the body isn't a zip. */
export const UNEXPECTED_RESPONSE = 'UNEXPECTED_RESPONSE';

const SERVICE_ERROR_PREFIX = /^\s*Error Code: \S+\s+Message: /;

/**
 * The UTF-8 text whose bytes `text` holds one per character, if it is that: every character is a byte
 * (at most U+00FF) and the bytes are valid UTF-8. Otherwise `text` as it is.
 */
export function fromLatin1View(text: string): string {
  // eslint-disable-next-line no-control-regex
  if (!/^[\u0000-\u00ff]*$/.test(text)) {
    return text;
  }
  const decoded = Buffer.from(text, 'latin1').toString('utf8');
  return decoded.includes('\ufffd') ? text : decoded;
}

/** Same rule as the server: a letter, then letters, digits or single underscores; no trailing underscore. */
const API_NAME = /^[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)*$/;
const MAX_API_NAME_LENGTH = 80;

/** Whether the server accepts `value` as an API name to export. Namespaced names (ns__Name) aren't. */
export function isExportableApiName(value: string): boolean {
  return value.length <= MAX_API_NAME_LENGTH && API_NAME.test(value);
}

/** A 15- or 18-character record id. Tableau Next ids start with a digit, so none of them is an API name. */
const RECORD_ID = /^\d[A-Za-z0-9]{14}(?:[A-Za-z0-9]{3})?$/;

/** Fails before any call when `value` can't be an API name, e.g. a record id or a label. */
export function assertApiName(type: ExportAssetType, value: string): void {
  if (RECORD_ID.test(value)) {
    throw createNamedError(messages, 'error.RecordIdNotApiName', 'InvalidApiNameError', [value, type]);
  }
  if (!isExportableApiName(value)) {
    throw messages.createError('error.InvalidApiName', [value, type], [MAX_API_NAME_LENGTH]);
  }
}

/**
 * Checks the zip is at the version that was asked for and holds every asset that was asked for. API names
 * are matched without case, as the org treats them.
 */
export function checkExportZip(zip: ExportZip, request: ExportRequest): void {
  const { exportVersion } = zip.manifest;
  if (request.targetVersion !== undefined && exportVersion !== request.targetVersion) {
    throw unexpected(`exported at ${exportVersion}, but ${request.targetVersion} was requested`);
  }
  const key = (type: string, apiName: string): string => `${type}:${apiName.toLowerCase()}`;
  const inZip = new Set(zip.manifest.assets.map((a) => key(a.type, a.apiName)));
  for (const { type, apiName } of request.assets) {
    if (!inZip.has(key(type, apiName))) {
      throw unexpected(`${type} ${apiName} is missing`);
    }
  }
}

/**
 * The create body without what belongs to the source org: record ids (the target assigns new ones),
 * lastModifiedDate, and the workspace (import sets the target's). Import applies it, so the export file
 * keeps the server's payload as it is. Does not change its argument.
 */
export function withoutSourceFields(type: AssetType, exported: Json): Json {
  const body = structuredClone(exported);
  delete body.id;
  delete body.lastModifiedDate;
  if (type === ASSET_TYPE.Visualization) {
    delete body.view?.id;
    delete body.workspace?.label;
  } else if (type === ASSET_TYPE.Dashboard) {
    delete body.workspaceIdOrApiName;
    for (const layout of records(body.layouts)) {
      delete layout.id;
      for (const page of records(layout.pages)) {
        delete page.id;
        records(page.widgets).forEach((widget) => delete widget.id);
      }
    }
    records(isRecord(body.widgets) ? Object.values(body.widgets) : []).forEach((widget) => delete widget.id);
  }
  return body;
}

function records(value: unknown): Json[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

/*
 * The server has no distinct error codes for these cases, so they're told apart by message. If one of these
 * messages changes on the server, the error still surfaces, just without the specific next step.
 */

/**
 * AppAssetMetadataExportResource answers a closed gate as if the endpoint didn't exist: RESOURCE_NOT_FOUND
 * with exactly this message, thrown before the service, so without the "Error Code:" prefix.
 */
const GATE_CLOSED_MESSAGE = 'Not found';
/** The export service, for a type the org has no exporter for. It names the type by its label ("semantic model"). */
const TYPE_UNSUPPORTED = /^Exporting assets of type '([^']+)' isn't supported\.?$/;
/** The server's type labels (ExportedAssetType.getLabel()), by type. */
const TYPE_BY_LABEL: Record<string, ExportAssetType> = {
  workspace: ASSET_TYPE.Workspace,
  dashboard: ASSET_TYPE.Dashboard,
  visualization: ASSET_TYPE.Visualization,
  'semantic model': ASSET_TYPE.SemanticModel,
};
/**
 * The export service rejects a targetVersion it doesn't know (a patch newer than its build) or one newer than
 * the org. The plugin sends the source org's own version, so either means the org and its export API disagree.
 */
const TARGET_VERSION_REJECTED = /^(Specify targetVersion as |targetVersion \S+ is newer than this org's version)/;
/** AppAssetMetadataExportServiceImpl, when the export with its dependencies would go over the limit. */
const TOO_MANY_ASSETS = /would include more than (\d+) assets with their dependencies/;
/** AppAssetMetadataExportResource checks checkAccess(orgHasTableauEnabled); the denial names the check. */
const TABLEAU_NOT_ENABLED = 'orgHasTableauEnabled';

/**
 * Turns a rejected export call into an error that says what failed and what to do next. `sourceOrg` names
 * the org in the message. Anything that isn't an ExportApiError is returned as it is.
 */
export function exportError(e: unknown, sourceOrg: string, requestedVersion?: string): unknown {
  if (!(e instanceof ExportApiError)) {
    return e;
  }
  const { errorCode, message } = e;
  if (errorCode === UNEXPECTED_RESPONSE) {
    // The client's own code: a 200 that isn't a zip (an older build of the endpoint, or a proxy page). Same
    // error as a zip that can't be read.
    return unexpected('a JSON body instead of a zip file', e);
  }
  if (errorCode === 'NOT_FOUND' || (errorCode === 'RESOURCE_NOT_FOUND' && message === GATE_CLOSED_MESSAGE)) {
    // NOT_FOUND: no such endpoint (the org is older than 264). "Not found": the export gate is closed.
    return messages.createError('error.ExportApiUnavailable', [sourceOrg], [], e);
  }
  const invalid = errorCode === 'INVALID_INPUT' ? invalidInputError(e, sourceOrg, requestedVersion) : undefined;
  if (invalid) {
    return invalid;
  }
  switch (errorCode ?? '') {
    case 'RESOURCE_NOT_FOUND':
      return messages.createError('error.AssetNotFound', [message], [], e);
    case 'ACCESS_DENIED':
      if (message.includes(TABLEAU_NOT_ENABLED)) {
        return createNamedError(messages, 'error.TableauNotEnabled', 'AccessDeniedError', [sourceOrg], e);
      }
      return messages.createError('error.AccessDenied', [message], [], e);
    case 'PARTIAL_SEMANTIC_MODEL':
      return messages.createError('error.PartialSemanticModel', [message], [], e);
    case 'VERSION_NOT_SUPPORTED':
      return messages.createError('error.VersionNotSupported', [message], [], e);
    default:
      return messages.createError(
        'error.ExportFailed',
        [sourceOrg, [errorCode, message].filter(Boolean).join(': ')],
        [],
        e
      );
  }
}

/** The INVALID_INPUT rejections export explains; undefined for the rest. */
function invalidInputError(e: ExportApiError, sourceOrg: string, requestedVersion?: string): SfError | undefined {
  const { message } = e;
  const tooMany = TOO_MANY_ASSETS.exec(message);
  if (tooMany) {
    return messages.createError('error.TooManyAssets', [tooMany[1]], [], e);
  }
  const unsupported = TYPE_UNSUPPORTED.exec(message);
  if (unsupported) {
    // The label ("semantic model"); older builds sent the type name ("SemanticModel").
    const label = unsupported[1];
    const type =
      TYPE_BY_LABEL[label.toLowerCase()] ??
      Object.values(ASSET_TYPE).find((t) => t.toLowerCase() === label.replace(/\s+/g, '').toLowerCase());
    return type === ASSET_TYPE.Workspace
      ? createNamedError(messages, 'error.WorkspaceExportUnsupported', 'ExportTypeUnsupportedError', [sourceOrg], e)
      : messages.createError('error.ExportTypeUnsupported', [sourceOrg, type ?? label], [type ?? label], e);
  }
  if (TARGET_VERSION_REJECTED.test(message)) {
    if (requestedVersion) {
      // The version came from --target-version (or was capped by --api-version), not from the org itself.
      return createNamedError(
        messages,
        'error.TargetVersionNotSupported',
        'VersionNotSupportedError',
        [sourceOrg, requestedVersion, message],
        e
      );
    }
    return createNamedError(messages, 'error.TargetVersionRejected', 'ExportFailedError', [sourceOrg, message], e);
  }
  return undefined;
}

export function unexpected(problem: string, cause?: unknown): SfError {
  return messages.createError('error.UnexpectedResponse', [problem], [], cause instanceof Error ? cause : undefined);
}

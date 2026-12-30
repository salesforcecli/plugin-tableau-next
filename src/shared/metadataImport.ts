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
import { JsonMap } from '@salesforce/ts-types';
import { createNamedError } from './errors.js';
import { ExportApiError } from './metadataExport.js';

Messages.importMessagesDirectoryFromMetaUrl(import.meta.url);
const messages = Messages.loadMessages('@salesforce/plugin-tableau-next', 'importer');

/*
 * The contract of the metadata-import API (core, release 264.17 or later; not in the public docs yet):
 *
 *   POST /app-assets/action/metadata-import             multipart; starts a job, answers with its id
 *   GET  /app-assets/action/metadata-import/{jobId}     the job and the result of each asset
 *
 * The statuses and codes below are the server's `@ConnectEnum` values. The plugin reads them without case and
 * treats an unknown one as a failure, so a value the server adds later doesn't turn into a success.
 */

/**
 * The server's limits that the plugin checks before sending, because they cost nothing to check and spare an upload.
 * The server checks all of its limits (also unzipped size and entries), so the plugin doesn't repeat those.
 */
export const IMPORT_LIMITS = {
  maxCompressedBytes: 10 * 1024 * 1024,
  maxAssets: 200,
};

/**
 * The first release with the metadata-import API: 264.17, analytics version 68.17. The plugin checks only the
 * major (an `--api-version` below it); the patch is the server's to check, as the target may not report it.
 */
export const FIRST_IMPORT_VERSION = { major: 68, patch: 17 };

export type ConflictMode = 'CreateOnly' | 'Upsert';

export type ImportRequest = {
  /** The workspace's id (the plugin looks it up first, so the server never creates one). */
  targetWorkspaceIdOrApiName: string;
  conflictMode: ConflictMode;
  validateOnly: boolean;
  /** Apply the file's shares to the assets the import creates. Omitted when false. */
  applyShares?: boolean;
};

export type DataCloudDependency = { name?: string; type?: string; found?: string | boolean };

/**
 * What the server would do with the asset's shares in a dry-run import. Null when the asset has no shares to
 * apply (for example, a workspace, or an update). The server returns this only when the import was called with
 * applyShares=true and validateOnly=true. Inner arrays hold the server's raw records; the plugin only reads lengths.
 */
export type SharePreview = {
  resolvedUsers?: JsonMap[];
  resolvedGroups?: JsonMap[];
  unresolvedUsers?: JsonMap[];
  unresolvedGroupDeveloperNames?: string[];
  truncated?: boolean;
};

/** One asset of a job: `Pending`, `Running`, `Succeeded`, `Failed`, `Skipped`, or in a dry run `WouldCreate` / `WouldUpdate`. */
export type ImportJobAsset = {
  apiName: string;
  type: string;
  status: string;
  /** `Create` or `Update`, once known. */
  operation?: string | null;
  /** The asset's id in the target org. */
  targetId?: string | null;
  errorCode?: string | null;
  message?: string | null;
  dataCloudDependencies?: DataCloudDependency[] | null;
  /** Dry-run only: what the server would do with the asset's shares. Null when there's nothing to apply. */
  sharePreview?: SharePreview | null;
  /** Real import only: what the server did with the asset's shares. Shape not yet probed; passed through as-is. */
  shareOutcome?: JsonMap | null;
};

/** The job: `Queued`, `Running`, `Succeeded` or `Failed`. */
export type ImportJob = {
  jobId: string;
  status: string;
  targetWorkspaceId?: string | null;
  message?: string | null;
  assets?: ImportJobAsset[] | null;
};

/** A status or code without case, spaces and punctuation, so `WouldCreate`, `would_create` and `WOULD-CREATE` match. */
export function norm(value: string | null | undefined): string {
  return (value ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

const IN_PROGRESS = ['queued', 'running', 'pending', 'inprogress'];

/** Done unless the job is known to be in progress, so a final status the plugin doesn't know (Cancelled) ends the wait. */
export function isJobDone(job: ImportJob): boolean {
  return !IN_PROGRESS.includes(norm(job.status));
}

/** A rejected import call: the server's error code and message (HTML-decoded). */
export class ImportApiError extends Error {
  public constructor(public readonly errorCode: string | undefined, message: string, cause?: unknown) {
    super(message, { cause });
    this.name = 'ImportApiError';
  }

  /** Same wire format as the export API's errors, so the parsing is shared. `latin1` is for a body read as latin1. */
  public static from(e: unknown, latin1 = false): ImportApiError {
    const parsed = ExportApiError.from(e, latin1);
    return new ImportApiError(parsed.errorCode, parsed.message, e);
  }
}

/** Not a server code: what TableauClient rejects with when a response isn't the JSON job. */
export const UNEXPECTED_RESPONSE = 'UNEXPECTED_RESPONSE';

/** The gate answers as if the endpoint didn't exist: RESOURCE_NOT_FOUND "Not found", before any other check. */
const GATE_CLOSED_MESSAGE = 'Not found';
const TABLEAU_NOT_ENABLED = 'orgHasTableauEnabled';

/**
 * Turns a rejected import call into an error that says what failed and what to do next. `org` names the
 * target org in the message. Anything that isn't an ImportApiError is returned as it is.
 */
export function importError(e: unknown, org: string): unknown {
  if (!(e instanceof ImportApiError)) {
    return e;
  }
  const { errorCode, message } = e;
  switch (errorCode ?? '') {
    case UNEXPECTED_RESPONSE:
      return messages.createError('error.UnexpectedImportResponse', [message], [], e);
    case 'NOT_FOUND':
      // No such endpoint: the org is older than 264.
      return createNamedError(messages, 'error.ImportApiMissing', 'TargetReleaseTooOldError', [org], e);
    case 'RESOURCE_NOT_FOUND':
      // Only the gate's exact answer means the API isn't served. Any other RESOURCE_NOT_FOUND is about the request
      // (for example a workspace that doesn't exist or can't be edited by the user), so the server's words are shown.
      return message === GATE_CLOSED_MESSAGE
        ? messages.createError('error.ImportNotEnabled', [org], [], e)
        : messages.createError('error.ImportResourceNotFound', [message.replace(/\.+$/, '')], [], e);
    case 'LIMIT_EXCEEDED':
      // Another import by the same user is running, or an org-wide limit was reached. The message says which.
      return messages.createError('error.ImportLimitExceeded', [message.replace(/\.+$/, '')], [], e);
    case 'NOT_IMPLEMENTED':
      return messages.createError('error.ImportNotImplemented', [message], [], e);
    case 'INVALID_INPUT':
    case 'MISSING_PARAM':
    case 'VERSION_NOT_SUPPORTED':
      // The server's wording is specific (which payload, which limit), so it is shown as it is.
      return messages.createError('error.ImportRejected', [message], [], e);
    case 'ACCESS_DENIED':
      return message.includes(TABLEAU_NOT_ENABLED)
        ? createNamedError(messages, 'error.TableauNotEnabled', 'AccessDeniedError', [org], e)
        : messages.createError('error.AccessDenied', ['start the import', message, ''], [], e);
    default:
      return messages.createError(
        'error.ImportFailed',
        ['start the import', [errorCode, message].filter(Boolean).join(': '), ''],
        [],
        e
      );
  }
}

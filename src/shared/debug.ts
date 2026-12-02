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
import { Logger } from '@salesforce/core';

/**
 * Debug logging, off unless SF_LOG_LEVEL=debug (or trace). Lines go to the sf CLI log file,
 * ~/.sf/sf-<date>.log, which the core Logger already scrubs of access tokens.
 *
 * Log names, ids, counts, versions and error codes only. Never log request or response bodies: they hold
 * customer content (labels, formulas, filter values).
 */
export type DebugLog = (message: string) => void;

export function debugLog(area: string): DebugLog {
  const logger = Logger.childFromRoot(`tableau-next:${area}`);
  return (message) => logger.debug(message);
}

/** Keys whose values are maps keyed by user-chosen names (widget, field, token names); shown as `*`. */
const MAP_KEYS = new Set(['widgets', 'fields', 'dynamicTokens']);

/**
 * The key paths in a read that the converted body doesn't have, e.g. `view.isOriginal`, so the log shows what
 * the allow-list dropped. A new field the create would accept shows up here until it's added. `renamed`
 * maps read keys sent under another name (they aren't dropped).
 */
export function droppedFields(output: unknown, input: unknown, renamed: Record<string, string> = {}): string[] {
  const kept = new Set(keyPaths(input));
  const sent = new Set(Object.keys(renamed));
  const dropped = new Set([...keyPaths(output)].filter((path) => !kept.has(path) && !sent.has(path.split('.')[0])));
  // Only the top-most dropped key: `createdBy`, not also `createdBy.id`.
  const parentDropped = (path: string): boolean =>
    path.split('.').some((_, i, parts) => i > 0 && dropped.has(parts.slice(0, i).join('.')));
  return [...dropped].filter((path) => !parentDropped(path)).sort();
}

/** Read-only keys every read has: ids, who/when, links. Counted, not listed, so the rest stand out. */
const EXPECTED = /^(id|createdBy|createdDate|lastModifiedBy|lastModifiedDate|url|\w+Url)$/;

/** `dropped 14 field(s): 11 ids, audit fields and URLs, plus permissions, view.isOriginal, ...` */
export function describeDropped(dropped: string[]): string {
  const other = dropped.filter((path) => !EXPECTED.test(path.split('.').pop() ?? ''));
  const expected = dropped.length - other.length;
  return `dropped ${dropped.length} field(s): ${expected} ids, audit fields and URLs, plus ${
    other.join(', ') || 'nothing else'
  }`;
}

function keyPaths(value: unknown, prefix = '', inMap = false): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((item) => keyPaths(item, prefix));
  }
  if (value === null || typeof value !== 'object') {
    return [];
  }
  return Object.entries(value).flatMap(([key, child]) => {
    const path = `${prefix}${inMap ? '*' : key}`;
    return [path, ...keyPaths(child, `${path}.`, !inMap && MAP_KEYS.has(key))];
  });
}

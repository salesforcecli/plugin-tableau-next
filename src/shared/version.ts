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

Messages.importMessagesDirectoryFromMetaUrl(import.meta.url);
const messages = Messages.loadMessages('@salesforce/plugin-tableau-next', 'shared');

/**
 * A Tableau Next analytics version: the release (major, e.g. 68) plus the patch within it (e.g. 7).
 * Dashboard and visualization specs are sensitive to both, and the Connect API pins reads/writes to a
 * patch via the `minorVersion` query parameter.
 */
export type AnalyticsVersion = { major: number; patch: number };

/**
 * Parses the `analyticsVersion` string returned by `/tableau/data-assets/version` ("68.07" = release 68,
 * patch 7; "68.0" = patch 0). Also accepts the `--target-version` flag value in the same format.
 */
export function parseAnalyticsVersion(value: string): AnalyticsVersion {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(value.trim());
  if (!match) {
    throw messages.createError('error.InvalidAnalyticsVersion', [value]);
  }
  return { major: Number(match[1]), patch: Number(match[2] ?? '0') };
}

/**
 * Parses the `/releaseVersion.jsp` page ("ReleaseName=264.7.3" = core release 264, patch 7) into an
 * analytics version (68.07). Core releases step by 2 per API version, so 264 → 68 and 262 → 67.
 * Dev workspaces show only the release ("ReleaseName=264"); that reads as patch 0, the safe low end.
 */
export function parseReleaseName(page: string): AnalyticsVersion {
  const match = /ReleaseName=(\d+)(?:\.(\d+))?/.exec(page);
  if (!match || Number(match[1]) % 2 !== 0) {
    throw messages.createError('error.UnknownReleaseVersion');
  }
  return { major: (Number(match[1]) - 128) / 2, patch: Number(match[2] ?? '0') };
}

/** The core release of an analytics version, the inverse of {@link parseReleaseName}: 68 -> 264. */
export function releaseNameFor(version: AnalyticsVersion): number {
  return version.major * 2 + 128;
}

export function formatAnalyticsVersion(version: AnalyticsVersion): string {
  return `${version.major}.${String(version.patch).padStart(2, '0')}`;
}

export function compareAnalyticsVersions(a: AnalyticsVersion, b: AnalyticsVersion): number {
  return a.major !== b.major ? a.major - b.major : a.patch - b.patch;
}

export function minAnalyticsVersion(a: AnalyticsVersion, b: AnalyticsVersion): AnalyticsVersion {
  return compareAnalyticsVersions(a, b) <= 0 ? a : b;
}

/** The release of a REST API version such as the `--api-version` flag's ("67.0" -> 67). */
export function parseApiVersion(value: string): number {
  return Number(value.split('.')[0]);
}

/**
 * `version`, capped at release `maxRelease` (from `--api-version`): a newer release drops to that release's
 * patch 0, the safe low end; the same or an older release is kept as is, patch included.
 */
export function capAnalyticsVersion(version: AnalyticsVersion, maxRelease?: number): AnalyticsVersion {
  return maxRelease === undefined || version.major <= maxRelease ? version : { major: maxRelease, patch: 0 };
}

/** The REST API version segment for a release, e.g. 68 -> "68.0". */
export function apiVersionFor(version: AnalyticsVersion): string {
  return `${version.major}.0`;
}

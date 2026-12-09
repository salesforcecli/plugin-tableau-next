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
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execCmd, type ExecCmdResult, TestSession } from '@salesforce/cli-plugins-testkit';
import { expect } from 'chai';
import JSZip from 'jszip';
import type { TableauNextExportResult } from '../../src/commands/tableau-next/export.js';
import type { TableauNextImportResult } from '../../src/commands/tableau-next/import.js';
import { type Bundle, readBundle } from '../../src/shared/bundle.js';

/** A core release and its patch, as an org's `/releaseVersion.jsp` shows them: 264.14 for "ReleaseName=264.14.2". */
export type CoreRelease = { release: number; patch: number };

// What the round-trip NUTs share: the env they need, logging in to the source and target orgs, REST calls and
// plugin commands with retries, and cleanup. Locally they use orgs you already logged in to with
// `sf org login web`; in CI they log in as integration users with JWT. See "Running NUTs locally" in
// CONTRIBUTING.md.
export const config = {
  TN_SOURCE_ORG: process.env.TN_SOURCE_ORG,
  TN_SOURCE_WORKSPACE: process.env.TN_SOURCE_WORKSPACE,
  TN_TARGET_ORG: process.env.TN_TARGET_ORG,
  TN_TARGET_WORKSPACE: process.env.TN_TARGET_WORKSPACE,
};
const missing = Object.entries(config)
  .filter(([, value]) => !value)
  .map(([name]) => name);

/** `describe`, or `describe.skip` with the missing env vars in its title when any is unset. */
export const describeWithOrgs = (title: string, suite: () => void): void => {
  (missing.length > 0 ? describe.skip : describe)(
    `${title}${missing.length > 0 ? ` (skipped: set ${missing.join(', ')})` : ''}`,
    suite
  );
};

/** JWT login for one org, from TN_<SIDE>_USERNAME, _CLIENT_ID, _JWT_KEY (the private key) and _INSTANCE_URL. */
const jwtLogin = (side: 'SOURCE' | 'TARGET'): Record<'username' | 'clientId' | 'key' | 'instanceUrl', string> => ({
  username: process.env[`TN_${side}_USERNAME`] ?? '',
  clientId: process.env[`TN_${side}_CLIENT_ID`] ?? '',
  key: process.env[`TN_${side}_JWT_KEY`] ?? '',
  instanceUrl: process.env[`TN_${side}_INSTANCE_URL`] ?? '',
});
const jwt = { source: jwtLogin('SOURCE'), target: jwtLogin('TARGET') };
const ciAuth = [jwt.source, jwt.target].every((login) => Object.values(login).every(Boolean));

// TestSession points HOME at the session dir and switches to the file-based keychain, which hides (and on
// macOS can't decrypt) your CLI auth. Commands here run with your real home and keychain instead; only for
// the round-trip NUTs, so the no-org NUTs keep their empty home. os.userInfo() rather than HOME: an earlier
// session in the same mocha worker may have changed HOME. The CLI uses the file keychain iff ~/.sfdx/key.json
// exists. A function, read at call time: process.env must be complete because execCmd's `env` option replaces
// the child's environment rather than adding to it (PATH included).
const realHome = userInfo().homedir;
const realAuthEnv = (): NodeJS.ProcessEnv => ({
  ...process.env,
  HOME: realHome,
  USERPROFILE: realHome,
  SF_USE_GENERIC_UNIX_KEYCHAIN: String(existsSync(join(realHome, '.sfdx', 'key.json'))),
});
// With JWT logins (CI), the orgs are logged in inside the session's own home, so the session env is used as is.
const cliEnv = (): NodeJS.ProcessEnv => (ciAuth ? { ...process.env } : realAuthEnv());

/** A JSON file from test/fixtures. */
export const readFixture = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', name), 'utf8')) as Record<
    string,
    unknown
  >;

/** Unique per run and a valid API name: letters and digits, single underscores. */
export const uniqueName = (prefix: string): string =>
  `${prefix}_${Date.now().toString(36)}${randomBytes(3).toString('hex')}`;

// eslint-disable-next-line no-console
export const log = (message: string): void => console.log(message);

const RETRY_DELAYS_MS = [5000, 15_000, 30_000];
/** Network failures as Node, jsforce and the CLI report them. */
const NETWORK_ERROR =
  /ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|EPIPE|socket hang up|fetch failed|network|timed? ?out/i;

/**
 * Runs an API call, retrying it after a short wait while `isTransient` says the failure is temporary (5xx,
 * timeout, dropped connection). Anything else, including 4xx, is returned at once for the caller to assert.
 * Not mocha's this.retries(): that re-runs only the failing it(), not before().
 */
export const withRetries = async <T>(what: string, call: () => T, isTransient: (result: T) => boolean): Promise<T> => {
  let result = call();
  for (const delay of RETRY_DELAYS_MS) {
    if (!isTransient(result)) break;
    log(`${what} failed with a temporary error; retrying in ${delay / 1000}s`);
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => setTimeout(resolve, delay));
    result = call();
  }
  return result;
};

export type RestResponse = { status?: number; body: unknown; output: string };
/** No HTTP status means the request never got a response; only a network error makes that worth retrying. */
export const restIsTransient = ({ status, output }: RestResponse): boolean =>
  status === undefined ? NETWORK_ERROR.test(output) : status >= 500;

/** A failed plugin command is temporary if the error it reports is a 5xx or a network failure. */
const commandIsTransient = <T>({ jsonOutput, shellOutput }: ExecCmdResult<T>): boolean => {
  if (shellOutput.code === 0) return false;
  const error = [
    jsonOutput?.name,
    jsonOutput?.message,
    (jsonOutput as { errorCode?: string })?.errorCode,
    shellOutput.stderr,
  ].join(' ');
  return NETWORK_ERROR.test(error) || /ERROR_HTTP_5\d\d|SERVER_UNAVAILABLE|UNKNOWN_EXCEPTION|\b50[234]\b/.test(error);
};

/** An asset a test created in an org: how to look it up, and how to delete it once found. */
export type Created = { org: string; what: string; path: string; deletePath: (id: string) => string };

export const semanticModelIn = (org: string, name: string): Created => ({
  org,
  what: `semantic model ${name}`,
  path: `/ssot/semantic/models/${name}`,
  deletePath: (id) => `/ssot/semantic/models/${id}`,
});
export const visualizationIn = (org: string, name: string): Created => ({
  org,
  what: `visualization ${name}`,
  path: `/tableau/visualizations/${name}`,
  deletePath: (id) => `/tableau/visualizations/${id}`,
});
export const dashboardIn = (org: string, name: string): Created => ({
  org,
  what: `dashboard ${name}`,
  path: `/tableau/dashboards/${name}`,
  deletePath: (id) => `/tableau/dashboards/${id}`,
});
/** Deleted by name. Cleanup deletes it after what was created in it, since it was created first. */
export const workspaceIn = (org: string, name: string): Created => ({
  org,
  what: `workspace ${name}`,
  path: `/tableau/workspaces/${name}`,
  deletePath: () => `/tableau/workspaces/${name}`,
});

export type ImportOptions = { dryRun?: boolean; overwrite?: boolean; destinationWorkspace?: string };
/** How a failed import ended: its exit code and the error it reported. */
export type ImportFailure = { code: number; name?: string; message?: string };

/**
 * Writes a copy of an export zip in which `edit` has changed JSON entries, for checks of what import rejects.
 * `edit` gets each entry's path and parsed JSON, and returns the new JSON, or undefined to keep the entry.
 */
export const editExport = async (
  file: string,
  copy: string,
  edit: (path: string, json: Record<string, unknown>) => Record<string, unknown> | undefined
): Promise<string> => {
  const zip = await JSZip.loadAsync(readFileSync(file));
  for (const path of Object.keys(zip.files).filter((name) => name.endsWith('.json'))) {
    // eslint-disable-next-line no-await-in-loop
    const json = JSON.parse(await zip.file(path)!.async('string')) as Record<string, unknown>;
    const edited = edit(path, json);
    if (edited) zip.file(path, JSON.stringify(edited));
  }
  mkdirSync(dirname(copy), { recursive: true });
  writeFileSync(copy, await zip.generateAsync({ type: 'nodebuffer' }));
  return copy;
};

/** The source and target orgs of one round-trip suite, logged in, with a test session for files. */
export class OrgSession {
  public readonly sourceOrg: string;
  public readonly sourceWorkspace: string;
  public readonly targetOrg: string;
  public readonly destinationWorkspace: string;
  private session!: TestSession;
  private readonly restBase: Record<string, string> = {};
  /** What this run may have created, in creation order; cleanup deletes it in reverse. */
  private readonly created: Created[] = [];

  public constructor() {
    const {
      TN_SOURCE_ORG: sourceOrg,
      TN_SOURCE_WORKSPACE: sourceWorkspace,
      TN_TARGET_ORG: targetOrg,
      TN_TARGET_WORKSPACE: destinationWorkspace,
    } = config as Record<string, string>;
    this.sourceOrg = sourceOrg;
    this.sourceWorkspace = sourceWorkspace;
    this.targetOrg = targetOrg;
    this.destinationWorkspace = destinationWorkspace;
  }

  public get dir(): string {
    return this.session.dir;
  }

  /** Creates the test session, logs in to both orgs (CI only) and reads each org's REST API version. */
  public async start(): Promise<void> {
    this.session = await TestSession.create({ devhubAuthStrategy: 'NONE' });
    if (ciAuth) {
      for (const [alias, login] of [
        [this.sourceOrg, jwt.source],
        [this.targetOrg, jwt.target],
      ] as const) {
        const keyFile = join(this.session.dir, 'jwt.key');
        writeFileSync(keyFile, login.key, { mode: 0o600 });
        try {
          execCmd(
            `org login jwt --username ${login.username} --client-id ${login.clientId} --jwt-key-file "${keyFile}" --instance-url ${login.instanceUrl} --alias ${alias}`,
            { cli: 'sf', cwd: this.session.dir, ensureExitCode: 0 }
          );
        } finally {
          rmSync(keyFile, { force: true });
        }
      }
    }
    for (const org of [this.sourceOrg, this.targetOrg]) {
      const display = execCmd<{ apiVersion: string }>(`org display --target-org ${org} --json`, {
        cli: 'sf',
        env: cliEnv(),
        cwd: this.session.dir,
        ensureExitCode: 0,
      }).jsonOutput?.result;
      this.restBase[org] = `/services/data/v${String(display?.apiVersion)}`;
    }
  }

  /**
   * A REST call through `sf api request rest --include`, which prints the HTTP status line and headers before
   * the body. Its exit code doesn't reliably reflect the status (a malformed DELETE exits 0), so the status is
   * read from the output. Anything but a GET goes through a request file: on the command line, a DELETE is
   * rejected without a body.
   */
  public request(org: string, method: 'GET' | 'POST' | 'DELETE', path: string, json?: unknown): RestResponse {
    const url = `${this.restBase[org]}${path}`;
    let target = `"${url}"`;
    if (method !== 'GET') {
      const file = join(this.session.dir, 'request.json');
      writeFileSync(file, JSON.stringify({ url: { raw: url }, method, body: { mode: 'raw', raw: json ?? '' } }));
      target = `--file "${file}"`;
    }
    const { stdout, stderr } = execCmd(`api request rest ${target} --include --target-org ${org}`, {
      cli: 'sf',
      env: { ...cliEnv(), NO_COLOR: '1', FORCE_COLOR: '0' },
      cwd: this.session.dir,
    }).shellOutput;
    const status = /^HTTP\/[\d.]+ (\d{3})/m.exec(stdout)?.[1];
    // No blank line separates the headers from the body, so the body starts at the first line opening JSON.
    const bodyStart = stdout.search(/^[{[]/m);
    const text = status && bodyStart >= 0 ? stdout.slice(bodyStart).trim() : '';
    let body: unknown = text;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      // not JSON; keep the text
    }
    return { status: status ? Number(status) : undefined, body, output: `${stdout}${stderr}` };
  }

  public get(org: string, path: string): Promise<RestResponse> {
    return withRetries(`GET ${path} in ${org}`, () => this.request(org, 'GET', path), restIsTransient);
  }

  /** The asset's id on 200, undefined on 404; anything else (an expired login, a 5xx) fails. */
  public async find(org: string, what: string, path: string): Promise<string | undefined> {
    const { status, body, output } = await this.get(org, path);
    if (status === 404) return undefined;
    if (status === 200) return String((body as { id?: unknown }).id);
    throw new Error(`Couldn't tell whether ${what} exists in ${org}:\n${output}`);
  }

  /**
   * Creates an asset with a POST, retrying temporary failures, and records it for cleanup first, so a create
   * whose response was lost is still cleaned up. Names are unique to the run, so whatever has the name was
   * created by this run. A retried create whose first attempt went through fails as a duplicate; the lookup
   * confirms the asset is there anyway.
   */
  public async create(asset: Created, postPath: string, definition: unknown): Promise<void> {
    this.created.push(asset);
    const created = await withRetries(
      `creating ${asset.what} in ${asset.org}`,
      () => this.request(asset.org, 'POST', postPath, definition),
      restIsTransient
    );
    if (created.status !== 201 && created.status !== 200) {
      expect(
        await this.find(asset.org, asset.what, asset.path),
        `Couldn't create ${asset.what}:\n${created.output}`
      ).to.be.a('string');
    }
  }

  /** Records assets an import may create, before running it, so cleanup runs even if the import fails. */
  public expectCreated(...assets: Created[]): void {
    this.created.push(...assets);
  }

  /** Plugin commands that only read (export) are retried; import isn't, since a retry could import twice. */
  public runReadOnly<T>(what: string, command: string): Promise<ExecCmdResult<T>> {
    return withRetries(what, () => execCmd<T>(command, { env: cliEnv(), cwd: this.session.dir }), commandIsTransient);
  }

  /** Exports from the source org, at the version the target org accepts. */
  public export(
    what: string,
    assetFlags: string,
    outputDir = this.session.dir
  ): Promise<ExecCmdResult<TableauNextExportResult>> {
    return this.runReadOnly<TableauNextExportResult>(
      what,
      `tableau-next export --source-org ${this.sourceOrg} --target-org ${this.targetOrg} ${assetFlags} --output-dir "${outputDir}" --json`
    );
  }

  /**
   * Exports `assetFlags` back from the target org with the plugin itself (export is read-only), and reads the
   * file. Undefined, with a log line, when the target org has no export API, so the caller skips its comparison.
   */
  public async readBack(version: string, assetFlags: string): Promise<Bundle | undefined> {
    const readBack = await this.runReadOnly<TableauNextExportResult>(
      'read-back export',
      `tableau-next export --source-org ${
        this.targetOrg
      } --target-version ${version} ${assetFlags} --output-dir "${join(this.session.dir, 'from-target')}" --json`
    );
    if (readBack.jsonOutput?.name === 'ExportApiUnavailableError') {
      log(`Not comparing the copies: ${this.targetOrg} has no Tableau Next export API to read them back with.`);
      return undefined;
    }
    expect(readBack.shellOutput.code, `read-back export failed: ${String(readBack.jsonOutput?.message)}`).to.equal(0);
    return readBundle(readBack.jsonOutput?.result.path as string);
  }

  /**
   * The org's core release and patch as `/releaseVersion.jsp` shows them ("ReleaseName=264.14.2" is release
   * 264, patch 14). Fetched and parsed here, without the plugin's client or version.ts, so tests can check the
   * version the plugin picks against one it didn't compute. Dev workspaces show only the release: patch 0.
   */
  public async coreRelease(org: string): Promise<CoreRelease> {
    const { shellOutput } = await withRetries(
      `reading the release version of ${org}`,
      () =>
        execCmd(`api request rest "/releaseVersion.jsp" --target-org ${org}`, {
          cli: 'sf',
          env: { ...cliEnv(), NO_COLOR: '1', FORCE_COLOR: '0' },
          cwd: this.session.dir,
        }),
      ({ shellOutput: { code, stdout, stderr } }) => code !== 0 && NETWORK_ERROR.test(`${stdout}${stderr}`)
    );
    expect(shellOutput.code, `Couldn't read the release version of ${org}:\n${shellOutput.stderr}`).to.equal(0);
    const match = shellOutput.stdout.match(/ReleaseName=(\d+)(?:\.(\d+))?/);
    expect(match, `No ReleaseName in the release page of ${org}:\n${shellOutput.stdout.slice(0, 500)}`).to.not.equal(
      null
    );
    return { release: Number(match![1]), patch: Number(match![2] ?? '0') };
  }

  /** Creates a workspace for this run, recorded for cleanup like any asset. */
  public createWorkspace(org: string, name: string): Promise<void> {
    return this.create(workspaceIn(org, name), '/tableau/workspaces', {
      name,
      label: name,
      description: 'Created by a tableau-next NUT run; deleted at the end of the run.',
    });
  }

  /**
   * Imports a file into the target org, by default into the destination workspace, and expects it to succeed.
   * Not retried, since a retry could import twice.
   */
  public import(
    file: string,
    dryRun: boolean,
    options: Omit<ImportOptions, 'dryRun'> = {}
  ): TableauNextImportResult | undefined {
    return execCmd<TableauNextImportResult>(this.importCommand(file, { ...options, dryRun }), {
      ensureExitCode: 0,
      env: cliEnv(),
      cwd: this.session.dir,
    }).jsonOutput?.result;
  }

  /** Imports a file that import must reject, and returns how it failed. Not retried. */
  public importFails(file: string, options: ImportOptions = {}): ImportFailure {
    const { jsonOutput, shellOutput } = execCmd(this.importCommand(file, options), {
      env: cliEnv(),
      cwd: this.session.dir,
    });
    const failure = { code: shellOutput.code, name: jsonOutput?.name, message: jsonOutput?.message };
    expect(failure.code, 'import should have failed').to.not.equal(0);
    return failure;
  }

  /** How each asset is used by a workspace of the target org (by default the destination), by asset id. */
  public async destinationUsage(workspace = this.destinationWorkspace): Promise<Map<string, string | undefined>> {
    const assets = (await this.get(this.targetOrg, `/tableau/workspaces/${workspace}/assets`)).body as {
      workspaceAssets?: Array<{ assetId?: string; assetUsageType?: string }>;
    };
    return new Map((assets.workspaceAssets ?? []).map((a) => [String(a.assetId), a.assetUsageType]));
  }

  /**
   * Before writing anything: exports `assetFlags`, which don't exist yet. A source org without the export API
   * says so, and the whole suite skips; one with it says the asset isn't found.
   */
  public async probeExport(context: Mocha.Context, assetFlags: string): Promise<void> {
    const probe = (await this.export('export probe', assetFlags)).jsonOutput;
    if (probe?.name === 'ExportApiUnavailableError') {
      log(`Skipping: ${this.sourceOrg} has no Tableau Next export API (${probe.name}).`);
      context.skip();
    }
    expect(probe?.name, `export probe: ${String(probe?.message)}`).to.equal('AssetNotFoundError');
  }

  /** Skips the suite unless both orgs have these data model objects, which the fixtures are built on. */
  public async requireDataModelObjects(context: Mocha.Context, names: string[]): Promise<void> {
    for (const org of [this.sourceOrg, this.targetOrg]) {
      for (const name of names) {
        // eslint-disable-next-line no-await-in-loop
        const { status, output } = await this.get(org, `/ssot/data-model-objects/${name}`);
        if (status === 404) {
          log(`Skipping: ${org} has no data model object ${name}.`);
          context.skip();
        }
        expect(status, `Couldn't look up ${name} in ${org}:\n${output}`).to.equal(200);
      }
    }
  }

  /** Deletes what this run created, newest first, in both orgs, even if one delete fails; then reports every failure. */
  public async cleanUp(): Promise<void> {
    const failures: unknown[] = [];
    for (const asset of [...this.created].reverse()) {
      try {
        // eslint-disable-next-line no-await-in-loop
        await this.delete(asset);
      } catch (e) {
        failures.push(e);
      }
    }
    await this.session?.clean();
    if (failures.length > 0) {
      throw failures.length === 1 ? failures[0] : new AggregateError(failures, 'Cleanup failed');
    }
  }

  private importCommand(file: string, { dryRun, overwrite, destinationWorkspace }: ImportOptions): string {
    return `tableau-next import --target-org ${this.targetOrg} --destination-workspace ${
      destinationWorkspace ?? this.destinationWorkspace
    } --file "${file}"${dryRun ? ' --dry-run' : ''}${overwrite ? ' --overwrite' : ''} --json`;
  }

  private async delete(asset: Created): Promise<void> {
    const id = await this.find(asset.org, asset.what, asset.path);
    if (!id) return;
    const path = asset.deletePath(id);
    const response = await withRetries(
      `DELETE ${path} in ${asset.org}`,
      () => this.request(asset.org, 'DELETE', path),
      restIsTransient
    );
    // 404: a retried delete whose first attempt went through. The lookup below confirms it's gone.
    expect(response.status, `Couldn't delete ${asset.what} ${id} from ${asset.org}:\n${response.output}`).to.be.oneOf([
      200, 204, 404,
    ]);
    expect(
      await this.find(asset.org, asset.what, asset.path),
      `${asset.what} is still in ${asset.org} after cleanup`
    ).to.equal(undefined);
  }
}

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
import { resolve } from 'node:path';
import { execCmd, TestSession } from '@salesforce/cli-plugins-testkit';
import { expect } from 'chai';

// Any existing file: these tests stop at org resolution, before the file is read.
const exportFile = resolve('test/fixtures/export-viz.json');

// These run against the built plugin without an org: flag validation and org resolution only.
// Round trips against real orgs need a Tableau Next-enabled org and a TESTKIT_AUTH_URL secret.
describe('tableau-next import NUTs', () => {
  let session: TestSession;

  before(async () => {
    session = await TestSession.create({ devhubAuthStrategy: 'NONE' });
  });

  after(async () => {
    await session?.clean();
  });

  it('needs an org when no default org is set', () => {
    const output = execCmd(`tableau-next import --destination-workspace Sales --file "${exportFile}" --json`, {
      ensureExitCode: 1,
    }).jsonOutput;
    expect(output?.name).to.equal('NoDefaultEnvError');
  });

  it('fails cleanly for an unknown target org', () => {
    const output = execCmd(
      `tableau-next import --target-org no-such-org@example.com --destination-workspace Sales --file "${exportFile}" --json`,
      { ensureExitCode: 1 }
    ).jsonOutput;
    expect(output?.name).to.equal('NamedOrgNotFoundError');
    expect(output?.warnings).to.have.length.greaterThan(0); // the beta warning
  });

  it('accepts --overwrite', () => {
    const output = execCmd(
      `tableau-next import --target-org no-such-org@example.com --destination-workspace Sales --file "${exportFile}" --overwrite --json`,
      { ensureExitCode: 1 }
    ).jsonOutput;
    expect(output?.name).to.equal('NamedOrgNotFoundError');
  });
});

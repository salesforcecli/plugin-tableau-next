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
import { execCmd, TestSession } from '@salesforce/cli-plugins-testkit';
import { expect } from 'chai';

// These run against the built plugin without an org: flag validation and org resolution only.
// Round trips against real orgs need a Tableau Next-enabled org and a TESTKIT_AUTH_URL secret.
describe('tableau-next export NUTs', () => {
  let session: TestSession;

  before(async () => {
    session = await TestSession.create({ devhubAuthStrategy: 'NONE' });
  });

  after(async () => {
    await session?.clean();
  });

  it('requires --source-org', () => {
    const output = execCmd('tableau-next export --dashboard D --target-version 68.0 --json', {
      ensureExitCode: 2,
    }).jsonOutput;
    expect(output?.message).to.include('source-org');
  });

  it('requires an asset flag', () => {
    const output = execCmd('tableau-next export --source-org my-sbx --target-version 68.0 --json', {
      ensureExitCode: 2,
    }).jsonOutput;
    expect(output?.message).to.include('--dashboard');
  });

  it("doesn't combine --workspace with other asset flags", () => {
    const output = execCmd(
      'tableau-next export --source-org my-sbx --workspace W --dashboard D --target-version 68.0 --json',
      { ensureExitCode: 2 }
    ).jsonOutput;
    expect(output?.message).to.match(/--workspace|--dashboard/);
  });

  it('accepts repeated and combined asset flags', () => {
    const output = execCmd(
      'tableau-next export --source-org no-such-org@example.com --dashboard D1 --dashboard D2 --visualization V --target-version 68.0 --json',
      { ensureExitCode: 1 }
    ).jsonOutput;
    expect(output?.name).to.equal('NamedOrgNotFoundError');
  });

  it('requires exactly one of --target-org and --target-version', () => {
    const output = execCmd('tableau-next export --source-org my-sbx --dashboard D --json', {
      ensureExitCode: 2,
    }).jsonOutput;
    expect(output?.message).to.match(/--target-org|--target-version/);
  });

  it('fails cleanly for an unknown source org', () => {
    const output = execCmd(
      'tableau-next export --source-org no-such-org@example.com --dashboard D --target-version 68.0 --json',
      { ensureExitCode: 1 }
    ).jsonOutput;
    expect(output?.name).to.equal('NamedOrgNotFoundError');
    expect(output?.warnings).to.have.length.greaterThan(0); // the beta warning
  });
});

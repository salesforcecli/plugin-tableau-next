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
import { expect } from 'chai';
import {
  apiVersionFor,
  capAnalyticsVersion,
  formatAnalyticsVersion,
  minAnalyticsVersion,
  parseAnalyticsVersion,
  parseApiVersion,
  parseReleaseName,
  releaseNameFor,
} from '../../src/shared/version.js';

describe('version', () => {
  it('parses release.patch', () => {
    expect(parseAnalyticsVersion('68.07')).to.deep.equal({ major: 68, patch: 7 });
    expect(parseAnalyticsVersion('68.0')).to.deep.equal({ major: 68, patch: 0 });
    expect(parseAnalyticsVersion('68')).to.deep.equal({ major: 68, patch: 0 });
  });

  it('rejects garbage', () => {
    expect(() => parseAnalyticsVersion('v68')).to.throw(/Invalid release version/);
  });

  it('picks the lower version', () => {
    const sbx = parseAnalyticsVersion('68.07');
    const prod = parseAnalyticsVersion('68.0');
    expect(minAnalyticsVersion(sbx, prod)).to.equal(prod);
    expect(minAnalyticsVersion(parseAnalyticsVersion('67.12'), sbx)).to.deep.equal({ major: 67, patch: 12 });
  });

  it('reads the core build from releaseVersion.jsp', () => {
    expect(parseReleaseName('<pre>\nReleaseName=264.7.3\n</pre>')).to.deep.equal({ major: 68, patch: 7 });
    expect(parseReleaseName('ReleaseName=262.15.1')).to.deep.equal({ major: 67, patch: 15 });
    expect(parseReleaseName('<pre>\nReleaseName=264\n</pre>')).to.deep.equal({ major: 68, patch: 0 });
    expect(() => parseReleaseName('<html>login</html>')).to.throw(/releaseVersion\.jsp/);
  });

  it('names the core release of a version', () => {
    expect(releaseNameFor({ major: 68, patch: 7 })).to.equal(264);
    expect(releaseNameFor(parseReleaseName('ReleaseName=262'))).to.equal(262);
  });

  it('caps a version at a release', () => {
    expect(capAnalyticsVersion({ major: 69, patch: 3 }, 68)).to.deep.equal({ major: 68, patch: 0 });
    expect(capAnalyticsVersion({ major: 68, patch: 5 }, 68)).to.deep.equal({ major: 68, patch: 5 });
    expect(capAnalyticsVersion({ major: 68, patch: 5 }, 69)).to.deep.equal({ major: 68, patch: 5 });
    expect(capAnalyticsVersion({ major: 68, patch: 5 })).to.deep.equal({ major: 68, patch: 5 });
    expect(parseApiVersion('67.0')).to.equal(67);
  });

  it('formats', () => {
    expect(formatAnalyticsVersion({ major: 68, patch: 7 })).to.equal('68.07');
    expect(apiVersionFor({ major: 68, patch: 7 })).to.equal('68.0');
  });
});

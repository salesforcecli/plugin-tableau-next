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
import { SfError } from '@salesforce/core';
import { ImportApiError, importError, isJobDone, norm, UNEXPECTED_RESPONSE } from '../../src/shared/metadataImport.js';

describe('metadataImport', () => {
  it('reads statuses without case or punctuation', () => {
    expect(norm('Would_Create')).to.equal('wouldcreate');
    expect(norm(undefined)).to.equal('');
    expect(isJobDone({ jobId: 'j', status: 'SUCCEEDED' })).to.be.true;
    expect(isJobDone({ jobId: 'j', status: 'Failed' })).to.be.true;
    expect(isJobDone({ jobId: 'j', status: 'Running' })).to.be.false;
  });

  it('knows a busy server by LIMIT_EXCEEDED', () => {
    expect(new ImportApiError('LIMIT_EXCEEDED', 'busy').isBusy).to.be.true;
    expect(new ImportApiError('INVALID_INPUT', 'bad').isBusy).to.be.false;
  });

  describe('importError', () => {
    const name = (code: string | undefined, message: string): string =>
      (importError(new ImportApiError(code, message), 'me@tgt.org') as SfError).name;

    it('names a closed gate, and tells it from a missing job', () => {
      expect(name('RESOURCE_NOT_FOUND', 'Not found')).to.equal('ImportNotEnabledError');
      expect(name('RESOURCE_NOT_FOUND', 'Job JOB1 not found')).to.equal('ImportJobNotFoundError');
    });

    it('treats RESOURCE_NOT_FOUND on the call that starts the job as a closed gate, whatever the message', () => {
      const e = importError(
        new ImportApiError('RESOURCE_NOT_FOUND', 'The requested resource does not exist.'),
        'org',
        true
      ) as SfError;
      expect(e.name).to.equal('ImportNotEnabledError');
    });

    it('does not repeat the full stop of the server message when a job is missing', () => {
      const e = importError(new ImportApiError('RESOURCE_NOT_FOUND', 'Job JOB1 not found.'), 'org') as SfError;
      expect(e.message).to.equal("The import job wasn't found: Job JOB1 not found.");
    });

    it('names a missing endpoint as an org that is too old', () => {
      expect(name('NOT_FOUND', 'The requested resource does not exist')).to.equal('TargetReleaseTooOldError');
    });

    it('shows INVALID_INPUT, MISSING_PARAM and VERSION_NOT_SUPPORTED as the server wrote them', () => {
      for (const code of ['INVALID_INPUT', 'MISSING_PARAM', 'VERSION_NOT_SUPPORTED']) {
        const e = importError(new ImportApiError(code, 'Detail here.'), 'org') as SfError;
        expect(e.name).to.equal('ImportRejectedError');
        expect(e.message).to.include('Detail here.');
      }
    });

    it('names NOT_IMPLEMENTED, access denials and unexpected bodies', () => {
      expect(name('NOT_IMPLEMENTED', 'no job service')).to.equal('ImportNotImplementedError');
      expect(name('ACCESS_DENIED', 'no')).to.equal('AccessDeniedError');
      expect(name('ACCESS_DENIED', 'orgHasTableauEnabled is false')).to.equal('AccessDeniedError');
      expect(name(UNEXPECTED_RESPONSE, 'not a job')).to.equal('UnexpectedImportResponseError');
      expect(name('SOMETHING', 'x')).to.equal('ImportFailedError');
    });

    it('returns anything else as it is', () => {
      const e = new Error('plain');
      expect(importError(e, 'org')).to.equal(e);
    });
  });
});

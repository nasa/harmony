
import { profanity } from '@2toad/profanity';
import { expect } from 'chai';
import { describe, it } from 'mocha';

import { hookTransactionEach } from '../../../../packages/util/test/helpers/db';
import { checkLabel, getLabelIds, normalizeLabel, setLabelsForJob } from '../../app/models/label';
import { buildJob, getFirstJob } from '../helpers/jobs';

// unit tests for `checkLabel`
describe('checkLabel', function () {
  before(function () {
    profanity.whitelist.addWords(['butt']);
    profanity.addWords(['foo']);
  });
  after(function () {
    profanity.whitelist.removeWords(['butt']);
    profanity.removeWords(['foo']);
  });

  it('should return null for valid labels', function () {
    // Examples of valid labels
    const validLabels = [
      'latest',
      '1.0',
      'v1.😱.1',
      'version_1.2.3',
      'a'.repeat(255), // Maximum length
    ];

    validLabels.forEach(label => {
      const result = checkLabel(label);
      expect(result).to.be.null;
    });
  });

  it('should return an error message for invalid labels', function () {
    // Examples of invalid labels
    const invalidLabels = [
      ['a'.repeat(256), 'Labels may not exceed 255 characters in length.'],
      ['foo', 'f** is not an allowed label'],
    ];

    for (const [label, errorMessage] of invalidLabels) {
      const result = checkLabel(label);
      expect(result).to.equal(errorMessage);
    }
  });

  it('should not return an error for labels on the allow list', function () {
    const result = checkLabel('butt');
    expect(result).to.equal(null);
  });

});

// unit tests for `normalizeLabel`
describe('normalizeLabel', function () {
  it('should trim leading/trailing whitespace', function () {
    expect(normalizeLabel('    okay   ')).to.equal('okay');
  });

  it('should convert to lowercase', function () {
    expect(normalizeLabel('AbC')).to.equal('abc');
  });
});

describe('label CRUD', function () {
  hookTransactionEach();
  beforeEach(async function () {
    this.job = await buildJob({ username: 'dummy' });
    this.job.save(this.trx);
  });

  const labels = ['foo', 'bar'];

  describe('set labels for job', async function () {
    it('sets the labels for the job', async function () {
      await setLabelsForJob(this.trx, this.job.jobID, this.job.username, labels);
      const newJob = await getFirstJob(this.trx);
      expect(newJob.labels).deep.equal(['bar', 'foo']);
    });
  });

  describe('update labels for job', async function () {
    const updatedLabels = ['baz', 'buzz'];
    it('updates the labels for the job', async function () {
      await setLabelsForJob(this.trx, this.job.jobID, this.job.username, labels);
      await setLabelsForJob(this.trx, this.job.jobID, this.job.username, updatedLabels);
      const newJob = await getFirstJob(this.trx);
      expect(newJob.labels).deep.equal(updatedLabels);
    });
  });

  describe('delete labels for job', async function () {
    it('deletes the labels for the job', async function () {
      await setLabelsForJob(this.trx, this.job.jobID, this.job.username, labels);
      await setLabelsForJob(this.trx, this.job.jobID, this.job.username, []);
      const newJob = await getFirstJob(this.trx);
      expect(newJob.labels).deep.equal([]);
    });
  });

  // retrieving job labels is tested implicitly in the other tests
});

describe('getLabelIds', function () {
  hookTransactionEach();
  beforeEach(async function () {
    const dummyJob = buildJob({ username: 'dummy' });
    await dummyJob.save(this.trx);
    await setLabelsForJob(this.trx, dummyJob.jobID, dummyJob.username, ['foo', 'bar']);
    const otherJob = buildJob({ username: 'other' });
    await otherJob.save(this.trx);
    await setLabelsForJob(this.trx, otherJob.jobID, otherJob.username, ['bar', 'baz']);
  });

  it('returns an empty list when no values are given', async function () {
    expect(await getLabelIds(this.trx, [])).to.eql([]);
  });

  it('returns the ids of existing labels and ignores values that are not labels', async function () {
    const ids = await getLabelIds(this.trx, ['foo', 'bar', 'baz', 'missing']);
    expect(ids.length).to.equal(3);
  });

  it('returns only the ids of labels the given user has used', async function () {
    const allIds = await getLabelIds(this.trx, ['foo', 'bar', 'baz']);
    const dummyIds = await getLabelIds(this.trx, ['foo', 'bar', 'baz'], 'dummy');
    expect(dummyIds.length).to.equal(2);
    expect(allIds).to.include.members(dummyIds);
    expect(await getLabelIds(this.trx, ['baz'], 'dummy')).to.eql([]);
  });

  it('returns an empty list for a user with no labels', async function () {
    expect(await getLabelIds(this.trx, ['foo', 'bar', 'baz'], 'nobody')).to.eql([]);
  });
});

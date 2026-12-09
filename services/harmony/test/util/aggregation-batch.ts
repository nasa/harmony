import axios, { AxiosError } from 'axios';
import { expect } from 'chai';
import { describe, it } from 'mocha';
import * as sinon from 'sinon';
import { SinonStub } from 'sinon';

import WorkItemUpdate from '../../app/models/work-item-update';
import * as aggregationBatch from '../../app/util/aggregation-batch';
import { resultItemSizes, sizeOfObject } from '../../app/util/aggregation-batch';
import env from '../../app/util/env';
import logger from '../../app/util/log';
import * as stac from '../../app/util/stac';
import { getItemDataFileLinks, StacItem } from '../../app/util/stac';
import { validOperation } from '../helpers/workflow-steps';

/**
 * Build a minimal STAC item with the given assets
 *
 * @param assets - the assets for the item
 * @returns a STAC item
 */
function buildItem(assets: StacItem['assets']): StacItem {
  return {
    stac_version: '1.0.0-beta.2',
    id: 'item',
    type: 'Feature',
    geometry: null,
    properties: {},
    links: [],
    assets,
  };
}

// a STAC item like the ones query-cmr outputs: a data link and an OPeNDAP link
const queryCmrItem = (n: number): StacItem => buildItem({
  data: { href: `https://data.example.com/granule${n}.nc`, roles: ['data'] },
  opendap: { href: `https://opendap.example.com/granule${n}.nc`, roles: ['data', 'opendap'] },
  browse: { href: `https://data.example.com/granule${n}.png`, roles: ['visual'] },
});

describe('util/aggregation-batch', function () {
  describe('getItemDataFileLinks', function () {
    it('returns the data asset links, excluding OPeNDAP and non-data assets', function () {
      expect(getItemDataFileLinks(queryCmrItem(0))).to.eql(['https://data.example.com/granule0.nc']);
    });

    it('includes assets with the data role regardless of their name', function () {
      const item = buildItem({
        'Giovanni URL': { href: 'https://giovanni.example.com/out.nc', roles: ['data'] },
        data1: { href: 's3://bucket/out.tif', roles: ['data'] },
      });
      expect(getItemDataFileLinks(item)).to.eql(['https://giovanni.example.com/out.nc', 's3://bucket/out.tif']);
    });

    it('returns an empty list for an item without assets', function () {
      expect(getItemDataFileLinks(buildItem(undefined))).to.eql([]);
    });
  });

  describe('sizeOfObject', function () {
    let headStub: SinonStub;
    afterEach(function () {
      headStub?.restore();
    });

    it('returns the Content-Length of the HEAD response', async function () {
      headStub = sinon.stub(axios, 'head').resolves({ headers: { 'content-length': '1234' } });
      expect(await sizeOfObject('https://example.com/a.nc', 'token', logger)).to.equal(1234);
    });

    it('sets a timeout on the HEAD request', async function () {
      headStub = sinon.stub(axios, 'head').resolves({ headers: { 'content-length': '1' } });
      await sizeOfObject('https://example.com/a.nc', 'token', logger);
      expect(headStub.firstCall.args[1].timeout).to.equal(env.objectSizeRequestTimeoutMs);
    });

    it('returns 0 when the response has no Content-Length', async function () {
      headStub = sinon.stub(axios, 'head').resolves({ headers: {} });
      expect(await sizeOfObject('https://example.com/a.nc', 'token', logger)).to.equal(0);
    });

    it('returns 0 when the HEAD request fails', async function () {
      headStub = sinon.stub(axios, 'head').rejects(new Error('Request failed with status code 405'));
      expect(await sizeOfObject('https://example.com/a.nc', 'token', logger)).to.equal(0);
    });

    it('does not retry HEAD requests that fail for reasons other than a timeout', async function () {
      headStub = sinon.stub(axios, 'head')
        .rejects(new AxiosError('Request failed with status code 405', 'ERR_BAD_REQUEST'));
      expect(await sizeOfObject('https://example.com/a.nc', 'token', logger)).to.equal(0);
      expect(headStub.callCount).to.equal(1);
    });

    describe('when HEAD requests time out', function () {
      let retriesStub: SinonStub;
      before(function () {
        retriesStub = sinon.stub(env, 'objectSizeRequestTimeoutRetries').get(() => 2);
      });
      after(function () {
        retriesStub.restore();
      });

      const timeoutError = (): AxiosError => new AxiosError('timeout of 10000ms exceeded', 'ECONNABORTED');

      it('retries and returns the size once a request succeeds', async function () {
        headStub = sinon.stub(axios, 'head');
        headStub.onCall(0).rejects(timeoutError());
        headStub.onCall(1).rejects(timeoutError());
        headStub.onCall(2).resolves({ headers: { 'content-length': '42' } });
        expect(await sizeOfObject('https://example.com/a.nc', 'token', logger)).to.equal(42);
        expect(headStub.callCount).to.equal(3);
      });

      it('returns 0 once the retries are exhausted', async function () {
        headStub = sinon.stub(axios, 'head').rejects(timeoutError());
        expect(await sizeOfObject('https://example.com/a.nc', 'token', logger)).to.equal(0);
        expect(headStub.callCount).to.equal(3);
      });

      it('retries ETIMEDOUT errors too', async function () {
        headStub = sinon.stub(axios, 'head');
        headStub.onCall(0).rejects(new AxiosError('timeout', 'ETIMEDOUT'));
        headStub.onCall(1).resolves({ headers: { 'content-length': '7' } });
        expect(await sizeOfObject('https://example.com/a.nc', 'token', logger)).to.equal(7);
        expect(headStub.callCount).to.equal(2);
      });

      it('makes a single attempt when retries are set to 0', async function () {
        const zeroRetriesStub = sinon.stub(env, 'objectSizeRequestTimeoutRetries').get(() => 0);
        try {
          headStub = sinon.stub(axios, 'head').rejects(timeoutError());
          expect(await sizeOfObject('https://example.com/a.nc', 'token', logger)).to.equal(0);
          expect(headStub.callCount).to.equal(1);
        } finally {
          zeroRetriesStub.restore();
        }
      });
    });
  });

  describe('resultItemSizes', function () {
    const operation = JSON.parse(validOperation);
    let readCatalogItemsStub: SinonStub;
    let sizeOfObjectStub: SinonStub;

    beforeEach(function () {
      // each catalog holds one item, like query-cmr output
      readCatalogItemsStub = sinon.stub(stac, 'readCatalogItems')
        .callsFake(async (url: string) => [queryCmrItem(Number(url.match(/catalog(\d+)/)[1]))]);
      sizeOfObjectStub = sinon.stub(aggregationBatch, 'sizeOfObject')
        .callsFake(async (url: string) => (url.includes('opendap') ? 0 : 100 + Number(url.match(/granule(\d+)/)[1])));
    });
    afterEach(function () {
      readCatalogItemsStub.restore();
      sizeOfObjectStub.restore();
    });

    const results = ['s3://b/catalog0.json', 's3://b/catalog1.json', 's3://b/catalog2.json'];

    it('uses the provided sizes without reading the catalogs when all are provided', async function () {
      const update = { results, outputItemSizes: [1, 2, 3] } as WorkItemUpdate;
      expect(await resultItemSizes(update, operation, logger, true)).to.eql([1, 2, 3]);
      expect(readCatalogItemsStub.callCount).to.equal(0);
    });

    it('returns one size per STAC item, aligned with the provided sizes', async function () {
      const update = { results, outputItemSizes: [1, 0, 3] } as WorkItemUpdate;
      expect(await resultItemSizes(update, operation, logger, true)).to.eql([1, 101, 3]);
    });

    it('does not look up OPeNDAP links', async function () {
      const update = { results } as WorkItemUpdate;
      expect(await resultItemSizes(update, operation, logger, true)).to.eql([100, 101, 102]);
      expect(sizeOfObjectStub.args.map((args) => args[0])).to.eql([
        'https://data.example.com/granule0.nc',
        'https://data.example.com/granule1.nc',
        'https://data.example.com/granule2.nc',
      ]);
    });

    it('does not make HTTP requests when HTTP sizes are not needed', async function () {
      const update = { results } as WorkItemUpdate;
      expect(await resultItemSizes(update, operation, logger, false)).to.eql([0, 0, 0]);
      expect(sizeOfObjectStub.callCount).to.equal(0);
    });

    it('still looks up S3 sizes when HTTP sizes are not needed, summing multiple data files', async function () {
      readCatalogItemsStub.callsFake(async () => [buildItem({
        data: { href: 's3://bucket/granule1.nc', roles: ['data'] },
        data1: { href: 's3://bucket/granule2.tif', roles: ['data'] },
        data2: { href: 'https://example.com/granule3.nc', roles: ['data'] },
      })]);
      const update = { results: ['s3://b/catalog0.json'] } as WorkItemUpdate;
      expect(await resultItemSizes(update, operation, logger, false)).to.eql([101 + 102]);
      expect(sizeOfObjectStub.callCount).to.equal(2);
    });

    it('stops reading catalogs after a read fails and rethrows the original error', async function () {
      const concurrencyStub = sinon.stub(env, 'objectSizeRequestConcurrency').get(() => 2);
      try {
        const readError = new Error('catalog1 read failed');
        let finishedReads = 0;
        readCatalogItemsStub.callsFake(async (url: string) => {
          if (url.includes('catalog1.')) {
            throw readError;
          }
          await new Promise((resolve) => setTimeout(resolve, 5));
          finishedReads += 1;
          return [queryCmrItem(0)];
        });
        const manyResults = Array.from({ length: 10 }, (_, i) => `s3://b/catalog${i}.json`);
        let caught: unknown;
        try {
          await resultItemSizes({ results: manyResults } as WorkItemUpdate, operation, logger, true);
        } catch (e) {
          caught = e;
        }
        expect(caught).to.equal(readError);
        // catalog0 was already in flight and finishes; nothing after the failure is started
        expect(readCatalogItemsStub.callCount).to.equal(2);
        expect(finishedReads).to.equal(1);
        expect(sizeOfObjectStub.callCount).to.equal(0);
      } finally {
        concurrencyStub.restore();
      }
    });

    it('limits the number of concurrent lookups', async function () {
      const concurrencyStub = sinon.stub(env, 'objectSizeRequestConcurrency').get(() => 2);
      try {
        let inFlight = 0;
        let maxInFlight = 0;
        sizeOfObjectStub.callsFake(async () => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise((resolve) => setTimeout(resolve, 5));
          inFlight -= 1;
          return 1;
        });
        const manyResults = Array.from({ length: 10 }, (_, i) => `s3://b/catalog${i}.json`);
        const sizes = await resultItemSizes({ results: manyResults } as WorkItemUpdate, operation, logger, true);
        expect(sizes).to.eql(new Array(10).fill(1));
        expect(maxInFlight).to.equal(2);
      } finally {
        concurrencyStub.restore();
      }
    });
  });
});

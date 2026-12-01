import * as http from 'http';
import { AddressInfo } from 'net';

import { expect } from 'chai';
import { after, before, describe, it } from 'mocha';

import RequestContext from '../../app/models/request-context';
import * as cmr from '../../app/util/cmr';
import { getCmrHealth } from '../../app/util/cmr';
import { isEdlHealthy } from '../../app/util/edl-api';
import env from '../../app/util/env';
import { CmrError } from '../../app/util/errors';
import logger from '../../app/util/log';

const TEST_TIMEOUT_MS = 300;

// How the stub server responds: 'hang' never responds, 'stall-body' sends the headers and part of
// the body and then stops, and 'ok' returns an empty collection search result
const stubServer = {
  behavior: 'hang' as 'hang' | 'stall-body' | 'ok',
  requestCount: 0,
  baseUrl: '',
  server: undefined as http.Server,
};

/**
 * Adds before / after hooks that run a local HTTP server responding according to
 * `stubServer.behavior`. Hung requests are left open until the server is closed.
 */
function hookStubServer(): void {
  before(async function () {
    stubServer.behavior = 'hang';
    stubServer.requestCount = 0;
    stubServer.server = http.createServer((_req, res) => {
      stubServer.requestCount += 1;
      if (stubServer.behavior === 'ok') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ feed: { entry: [] } }));
      } else if (stubServer.behavior === 'stall-body') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.write('{"feed": {');
      }
    });
    await new Promise<void>((resolve) => stubServer.server.listen(0, '127.0.0.1', resolve));
    stubServer.baseUrl = `http://127.0.0.1:${(stubServer.server.address() as AddressInfo).port}`;
  });
  after(async function () {
    stubServer.server.closeAllConnections();
    await new Promise((resolve) => stubServer.server.close(resolve));
  });
}

/**
 * Calls the given function, returning the error it throws
 *
 * @param fn - The function to call
 * @returns the error thrown, or undefined if none was
 */
async function errorFrom(fn: () => Promise<unknown>): Promise<Error | undefined> {
  try {
    await fn();
  } catch (e) {
    return e;
  }
  return undefined;
}

/**
 * Returns a request context with a logger
 *
 * @returns the request context
 */
function testContext(): RequestContext {
  const context = new RequestContext('timeouts');
  context.logger = logger;
  return context;
}

describe('CMR call timeouts', function () {
  hookStubServer();
  let originalBaseUrl: string;
  let originalTimeout: number;

  before(function () {
    originalBaseUrl = cmr.cmrApiConfig.baseURL;
    originalTimeout = env.cmrTimeoutMs;
    cmr.cmrApiConfig.baseURL = stubServer.baseUrl;
    env.cmrTimeoutMs = TEST_TIMEOUT_MS;
  });
  after(function () {
    cmr.cmrApiConfig.baseURL = originalBaseUrl;
    env.cmrTimeoutMs = originalTimeout;
    cmr.cmrCache.clear();
  });

  describe('when the CMR never responds', function () {
    before(function () {
      stubServer.behavior = 'hang';
    });

    it('fails with a 504 CmrError once CMR_TIMEOUT_MS passes', async function () {
      const start = Date.now();
      const error = await errorFrom(() => cmr.cmrGetBase(testContext(), '/search/collections.json', {}, 'token'));
      expect(error).to.be.instanceOf(CmrError);
      expect((error as CmrError).statusCode).to.equal(504);
      expect(error.message).to.equal(`Timed out waiting for a response from the CMR after ${TEST_TIMEOUT_MS / 1000} seconds`);
      expect(Date.now() - start).to.be.lessThan(TEST_TIMEOUT_MS * 5);
    });
  });

  describe('when the CMR stops sending the response body part way through', function () {
    before(function () {
      stubServer.behavior = 'stall-body';
    });

    it('fails with a 504 CmrError once CMR_TIMEOUT_MS passes', async function () {
      const error = await errorFrom(() => cmr.cmrGetBase(testContext(), '/search/collections.json', {}, 'token'));
      expect(error).to.be.instanceOf(CmrError);
      expect((error as CmrError).statusCode).to.equal(504);
    });
  });

  describe('when a cached CMR lookup times out', function () {
    before(async function () {
      cmr.cmrCache.clear();
      stubServer.behavior = 'hang';
      this.firstError = await errorFrom(() => cmr.getCollectionsByIds(testContext(), ['C123-TIMEOUT'], 'token'));
      stubServer.behavior = 'ok';
      this.requestsBeforeRetry = stubServer.requestCount;
      this.retryResult = await cmr.getCollectionsByIds(testContext(), ['C123-TIMEOUT'], 'token');
    });

    it('fails the lookup with the timeout error', function () {
      expect(this.firstError).to.be.instanceOf(CmrError);
      expect(this.firstError.statusCode).to.equal(504);
    });

    it('calls the CMR again for the next lookup rather than reusing the timed out one', function () {
      expect(stubServer.requestCount).to.equal(this.requestsBeforeRetry + 1);
      expect(this.retryResult).to.eql([]);
    });
  });

  describe('getCmrHealth when the CMR never responds', function () {
    before(function () {
      stubServer.behavior = 'hang';
    });

    it('reports the CMR as unhealthy', async function () {
      expect(await getCmrHealth()).to.eql({ healthy: false, message: 'Unable to get CMR health info.' });
    });
  });
});

describe('Earthdata Login call timeouts', function () {
  hookStubServer();
  let originalHost: string;
  let originalTimeout: number;

  before(function () {
    stubServer.behavior = 'hang';
    originalHost = env.oauthHost;
    originalTimeout = env.edlTimeoutMs;
    env.oauthHost = stubServer.baseUrl;
    env.edlTimeoutMs = TEST_TIMEOUT_MS;
  });
  after(function () {
    env.oauthHost = originalHost;
    env.edlTimeoutMs = originalTimeout;
  });

  it('reports EDL as unhealthy once EDL_TIMEOUT_MS passes when EDL never responds', async function () {
    const start = Date.now();
    expect(await isEdlHealthy(testContext())).to.equal(false);
    expect(Date.now() - start).to.be.lessThan(TEST_TIMEOUT_MS * 5);
  });
});

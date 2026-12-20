import { createHash } from 'crypto';
import * as http from 'http';
import { AddressInfo } from 'net';

import { expect } from 'chai';
import { after, before, describe, it } from 'mocha';

import RequestContext from '../../app/models/request-context';
import * as cmr from '../../app/util/cmr';
import { getCmrHealth } from '../../app/util/cmr';
import { edlCache, isEdlHealthy, verifyUserEula } from '../../app/util/edl-api';
import env from '../../app/util/env';
import { CmrError } from '../../app/util/errors';
import logger from '../../app/util/log';
import { stubEdlRequest, token, unstubEdlRequest } from '../helpers/auth';

const TEST_TIMEOUT_MS = 300;

// How the stub server responds: 'hang' never responds, 'stall-body' sends the headers and part of
// the body and then stops, 'late-stall-body' does the same but only sends the headers after most
// of the timeout has passed, and 'ok' returns okBody (JSON encoded unless it's a string) with
// okStatus and okContentType
const stubServer = {
  behavior: 'hang' as 'hang' | 'stall-body' | 'late-stall-body' | 'ok',
  okBody: {} as object | string,
  okStatus: 200,
  okContentType: 'application/json',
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
    stubServer.okBody = { feed: { entry: [] } };
    stubServer.okStatus = 200;
    stubServer.okContentType = 'application/json';
    stubServer.requestCount = 0;
    stubServer.server = http.createServer((_req, res) => {
      stubServer.requestCount += 1;
      const stallBody = (): void => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.write('{"feed": {');
      };
      if (stubServer.behavior === 'ok') {
        const { okBody } = stubServer;
        res.writeHead(stubServer.okStatus, { 'Content-Type': stubServer.okContentType });
        res.end(typeof okBody === 'string' ? okBody : JSON.stringify(okBody));
      } else if (stubServer.behavior === 'stall-body') {
        stallBody();
      } else if (stubServer.behavior === 'late-stall-body') {
        setTimeout(stallBody, TEST_TIMEOUT_MS * 0.8);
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

  describe('when the CMR sends the response headers late and then stalls sending the body', function () {
    before(function () {
      stubServer.behavior = 'late-stall-body';
    });

    it('fails once CMR_TIMEOUT_MS passes from the start of the call, not from when the headers arrived', async function () {
      const start = Date.now();
      const error = await errorFrom(() => cmr.cmrGetBase(testContext(), '/search/collections.json', {}, 'token'));
      expect((error as CmrError).statusCode).to.equal(504);
      expect(Date.now() - start).to.be.lessThan(TEST_TIMEOUT_MS * 1.5);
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

  describe('getCmrHealth', function () {
    after(function () {
      stubServer.okBody = { feed: { entry: [] } };
      stubServer.okStatus = 200;
      stubServer.okContentType = 'application/json';
    });

    it('reports the CMR as unhealthy when it never responds', async function () {
      stubServer.behavior = 'hang';
      expect(await getCmrHealth()).to.eql({ healthy: false, message: 'Unable to get CMR health info.' });
    });

    it('reports the CMR as unhealthy when it stops sending the response body part way through', async function () {
      stubServer.behavior = 'stall-body';
      expect(await getCmrHealth()).to.eql({ healthy: false, message: 'Unable to get CMR health info.' });
    });

    it('reports the CMR as healthy when it responds with a 200', async function () {
      stubServer.behavior = 'ok';
      stubServer.okStatus = 200;
      expect(await getCmrHealth()).to.eql({ healthy: true });
    });

    it('includes the JSON error in the message when the CMR returns a JSON error', async function () {
      stubServer.behavior = 'ok';
      stubServer.okStatus = 503;
      stubServer.okContentType = 'application/json';
      stubServer.okBody = { errors: ['Search is down'] };
      expect(await getCmrHealth()).to.eql({ healthy: false, message: 'CMR is down. {"errors":["Search is down"]}' });
    });

    it('includes the start of the page in the message when the CMR returns a non-JSON error page', async function () {
      stubServer.behavior = 'ok';
      stubServer.okStatus = 502;
      stubServer.okContentType = 'text/html';
      stubServer.okBody = `<html><body>Bad Gateway${'.'.repeat(400)}</body></html>`;
      expect(await getCmrHealth()).to.eql({
        healthy: false,
        message: `CMR is down. ${(stubServer.okBody as string).slice(0, 297)}...`,
      });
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

describe('EULA verification when Earthdata Login does not respond', function () {
  hookStubServer();
  const username = 'eula-timeout-user';
  const eulaId = 'eula-timeout-eula';
  // the edlCache key verifyUserEula uses. Only this entry is removed - other tests rely on what
  // earlier tests left in the cache.
  const cacheKey = createHash('md5').update(JSON.stringify({ username, eulaId })).digest('hex');
  let originalHost: string;
  let originalTimeout: number;

  before(async function () {
    originalHost = env.oauthHost;
    originalTimeout = env.edlTimeoutMs;
    env.oauthHost = stubServer.baseUrl;
    env.edlTimeoutMs = TEST_TIMEOUT_MS;
    edlCache.delete(cacheKey);
    stubEdlRequest('/oauth/token', { grant_type: 'client_credentials' }, token({ accessToken: 'fake_access' }));

    stubServer.behavior = 'hang';
    this.failedResult = await verifyUserEula(testContext(), username, eulaId);
    stubServer.behavior = 'ok';
    stubServer.okBody = { msg: 'EULA has been accepted' };
    this.requestsBeforeRetry = stubServer.requestCount;
    this.retryResult = await verifyUserEula(testContext(), username, eulaId);
  });
  after(function () {
    unstubEdlRequest();
    edlCache.delete(cacheKey);
    env.oauthHost = originalHost;
    env.edlTimeoutMs = originalTimeout;
  });

  it('reports the verification as failed', function () {
    expect(this.failedResult.statusCode).to.equal(500);
    expect(this.failedResult.error).to.include('timeout');
  });

  it('calls EDL again for the next verification rather than reusing the failure from the cache', function () {
    expect(stubServer.requestCount).to.equal(this.requestsBeforeRetry + 1);
    expect(this.retryResult).to.eql({ statusCode: 200, error: undefined, acceptEulaUrl: undefined });
  });
});

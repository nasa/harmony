import { expect } from 'chai';
import { describe, it } from 'mocha';
import { SinonStub, stub } from 'sinon';

import { imageNameToComponents, isImageReachable } from '../../app/util/container-registry';

const GHCR_CHALLENGE = 'Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:nasa/my-service:pull"';

/**
 * Stub the global fetch function for the duration of a describe block
 *
 * @param responses - The responses to return from consecutive fetch calls
 */
function hookFetch(responses: (Response | Error)[]): void {
  before(function () {
    const fetchStub = stub(globalThis, 'fetch');
    responses.forEach((response, i) => {
      if (response instanceof Error) {
        fetchStub.onCall(i).rejects(response);
      } else {
        fetchStub.onCall(i).resolves(response);
      }
    });
    this.fetchStub = fetchStub;
  });
  after(function () {
    (globalThis.fetch as SinonStub).restore();
    delete this.fetchStub;
  });
}

/**
 * Check whether an image is reachable before the tests in a describe block run, storing the
 * result in `this.result`. Must be called after `hookFetch` so the fetch stub is in place.
 *
 * @param imageName - The full name of the image including tag
 */
function hookIsImageReachable(imageName: string): void {
  before(async function () {
    this.result = await isImageReachable(imageName);
  });
  after(function () {
    delete this.result;
  });
}

describe('util/container-registry', function () {
  describe('#imageNameToComponents', function () {
    it('parses an image with a registry host', function () {
      expect(imageNameToComponents('ghcr.io/nasa/my-service:1.0.0')).to.deep.equal({
        registry: 'ghcr.io', repository: 'nasa/my-service', tag: '1.0.0',
      });
    });

    it('parses an image with a registry host that includes a port', function () {
      expect(imageNameToComponents('localhost:5000/my-service:latest')).to.deep.equal({
        registry: 'localhost:5000', repository: 'my-service', tag: 'latest',
      });
    });

    it('uses Docker Hub for an image without a registry host', function () {
      expect(imageNameToComponents('harmonyservices/query-cmr:latest')).to.deep.equal({
        registry: 'registry-1.docker.io', repository: 'harmonyservices/query-cmr', tag: 'latest',
      });
    });

    it('uses the Docker Hub library namespace for a single component image name', function () {
      expect(imageNameToComponents('giovanni-averaging-adapter:1.0.0')).to.deep.equal({
        registry: 'registry-1.docker.io', repository: 'library/giovanni-averaging-adapter', tag: '1.0.0',
      });
    });

    it('uses the Docker Hub registry API host for an image with an explicit docker.io host', function () {
      expect(imageNameToComponents('docker.io/harmonyservices/query-cmr:latest')).to.deep.equal({
        registry: 'registry-1.docker.io', repository: 'harmonyservices/query-cmr', tag: 'latest',
      });
    });

    it('uses the Docker Hub registry API host for an image with an explicit index.docker.io host', function () {
      expect(imageNameToComponents('index.docker.io/harmonyservices/query-cmr:latest')).to.deep.equal({
        registry: 'registry-1.docker.io', repository: 'harmonyservices/query-cmr', tag: 'latest',
      });
    });

    it('uses the Docker Hub library namespace for a single component image name with a docker.io host', function () {
      expect(imageNameToComponents('docker.io/alpine:3')).to.deep.equal({
        registry: 'registry-1.docker.io', repository: 'library/alpine', tag: '3',
      });
    });

    it('returns null for an image without a tag', function () {
      expect(imageNameToComponents('ghcr.io/nasa/my-service')).to.be.null;
    });

    it('returns null for an image with a registry port but no tag', function () {
      expect(imageNameToComponents('localhost:5000/my-service')).to.be.null;
    });
  });

  describe('#isImageReachable', function () {
    describe('when the registry returns the manifest without authentication', function () {
      hookFetch([new Response(null, { status: 200 })]);
      hookIsImageReachable('ghcr.io/nasa/my-service:1.0.0');

      it('returns true', function () {
        expect(this.result).to.be.true;
      });

      it('requests the tag manifest with a HEAD request', function () {
        const [url, options] = this.fetchStub.firstCall.args;
        expect(url).to.equal('https://ghcr.io/v2/nasa/my-service/manifests/1.0.0');
        expect(options.method).to.equal('HEAD');
        expect(options.headers.Accept).to.include('application/vnd.oci.image.index.v1+json');
      });
    });

    describe('when the registry requires an anonymous token and has the manifest', function () {
      hookFetch([
        new Response(null, { status: 401, headers: { 'WWW-Authenticate': GHCR_CHALLENGE } }),
        Response.json({ token: 'anonymous-token' }),
        new Response(null, { status: 200 }),
      ]);
      hookIsImageReachable('ghcr.io/nasa/my-service:1.0.0');

      it('returns true', function () {
        expect(this.result).to.be.true;
      });

      it('requests a token for the scope and service in the challenge', function () {
        const tokenUrl = new URL(this.fetchStub.secondCall.args[0]);
        expect(tokenUrl.origin + tokenUrl.pathname).to.equal('https://ghcr.io/token');
        expect(tokenUrl.searchParams.get('service')).to.equal('ghcr.io');
        expect(tokenUrl.searchParams.get('scope')).to.equal('repository:nasa/my-service:pull');
      });

      it('retries the manifest request with the token', function () {
        const [url, options] = this.fetchStub.thirdCall.args;
        expect(url).to.equal('https://ghcr.io/v2/nasa/my-service/manifests/1.0.0');
        expect(options.headers.Authorization).to.equal('Bearer anonymous-token');
      });
    });

    describe('when the token service returns the token as access_token', function () {
      hookFetch([
        new Response(null, { status: 401, headers: { 'WWW-Authenticate': GHCR_CHALLENGE } }),
        Response.json({ access_token: 'anonymous-token' }),
        new Response(null, { status: 200 }),
      ]);
      hookIsImageReachable('ghcr.io/nasa/my-service:1.0.0');

      it('returns true', function () {
        expect(this.result).to.be.true;
      });
    });

    describe('when the challenge does not include a scope', function () {
      hookFetch([
        new Response(null, { status: 401, headers: { 'WWW-Authenticate': 'Bearer realm="https://auth.docker.io/token",service="registry.docker.io"' } }),
        Response.json({ token: 'anonymous-token' }),
        new Response(null, { status: 200 }),
      ]);
      hookIsImageReachable('harmonyservices/query-cmr:latest');

      it('returns true', function () {
        expect(this.result).to.be.true;
      });

      it('requests pull access to the repository', function () {
        const tokenUrl = new URL(this.fetchStub.secondCall.args[0]);
        expect(tokenUrl.searchParams.get('scope')).to.equal('repository:harmonyservices/query-cmr:pull');
      });
    });

    describe('when the registry does not have the tag', function () {
      hookFetch([
        new Response(null, { status: 401, headers: { 'WWW-Authenticate': GHCR_CHALLENGE } }),
        Response.json({ token: 'anonymous-token' }),
        new Response(null, { status: 404 }),
      ]);
      hookIsImageReachable('ghcr.io/nasa/my-service:1.0.0');

      it('returns false', function () {
        expect(this.result).to.be.false;
      });
    });

    describe('when the registry requires authentication other than a bearer token', function () {
      hookFetch([new Response(null, { status: 401, headers: { 'WWW-Authenticate': 'Basic realm="registry"' } })]);
      hookIsImageReachable('registry.example.com/my-service:1.0.0');

      it('returns false', function () {
        expect(this.result).to.be.false;
      });

      it('does not request a token', function () {
        expect(this.fetchStub.callCount).to.equal(1);
      });
    });

    describe('when the token service refuses to issue a token', function () {
      hookFetch([
        new Response(null, { status: 401, headers: { 'WWW-Authenticate': GHCR_CHALLENGE } }),
        new Response(null, { status: 403 }),
      ]);
      hookIsImageReachable('ghcr.io/nasa/my-service:1.0.0');

      it('returns false', function () {
        expect(this.result).to.be.false;
      });
    });

    describe('when the token service returns a null JSON body', function () {
      hookFetch([
        new Response(null, { status: 401, headers: { 'WWW-Authenticate': GHCR_CHALLENGE } }),
        Response.json(null),
      ]);
      hookIsImageReachable('ghcr.io/nasa/my-service:1.0.0');

      it('returns false', function () {
        expect(this.result).to.be.false;
      });

      it('does not retry the manifest request', function () {
        expect(this.fetchStub.callCount).to.equal(2);
      });
    });

    describe('when the registry cannot be reached', function () {
      hookFetch([new TypeError('fetch failed')]);
      hookIsImageReachable('ghcr.io/nasa/my-service:1.0.0');

      it('returns false', function () {
        expect(this.result).to.be.false;
      });
    });

    describe('when the image name has no tag', function () {
      hookFetch([]);
      hookIsImageReachable('ghcr.io/nasa/my-service');

      it('returns false', function () {
        expect(this.result).to.be.false;
      });

      it('does not make any requests', function () {
        expect(this.fetchStub.callCount).to.equal(0);
      });
    });
  });
});

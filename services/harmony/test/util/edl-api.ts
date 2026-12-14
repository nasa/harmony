import { expect } from 'chai';
import { describe, it } from 'mocha';

import RequestContext from '../../app/models/request-context';
import {
  edlCache, getEdlGroupInformation,
} from '../../app/util/edl-api';
import logger from '../../app/util/log';
import { stubEdlRequest, token, unstubEdlRequest } from '../helpers/auth';

/**
 * Returns a request context with a logger
 *
 * @returns the request context
 */
function testContext(): RequestContext {
  const context = new RequestContext('1234');
  context.logger = logger;
  return context;
}

describe('util/edl-api', function () {
  describe('getEdlGroupInformation', function () {
    const usernames = ['joe', 'eve', 'buzz'];
    before(function () {
      stubEdlRequest(
        '/oauth/token',
        { grant_type: 'client_credentials' },
        token({ accessToken: 'fake_access' }),
      );
      // look up the groups from EDL rather than using results cached by earlier tests
      for (const username of usernames) edlCache.delete(username);
    });
    after(function () {
      unstubEdlRequest();
    });
    describe('when the user is not part of the service deployers group', function () {
      it('returns isServiceDeployer:false', async function () {
        const groups = await getEdlGroupInformation(testContext(), 'joe');
        expect(groups.isServiceDeployer).is.false;
      });
    });
    describe('when the user is part of the service deployers and log viewers group', function () {
      it('returns isServiceDeployer:true', async function () {
        const groups = await getEdlGroupInformation(testContext(), 'eve');
        expect(groups.isServiceDeployer).is.true;
      });
    });
    describe('when the user is part of the service deployers group', function () {
      it('returns isServiceDeployer:true', async function () {
        const groups = await getEdlGroupInformation(testContext(), 'buzz');
        expect(groups.isServiceDeployer).is.true;
      });
    });
  });
});

import { execFileSync } from 'child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import * as http from 'http';
import * as https from 'https';
import { AddressInfo } from 'net';
import { tmpdir } from 'os';
import * as path from 'path';

import { expect } from 'chai';
import { after, before, describe, it } from 'mocha';

import { fixtureDb } from './helpers/db';
import { getValidationErrors } from '../../../packages/util/env';
import { createApp, createServer } from '../app/server';
import { AnalyticsQueryHarmonyEnv } from '../app/util/env';

/**
 * GET a path from a server, resolving to the status and body
 */
function get(url: string, options: https.RequestOptions = {}): Promise<{ status: number, body: string }> {
  const client = url.startsWith('https:') ? https : http;
  return new Promise((resolve, reject) => {
    client.get(url, options, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    }).on('error', reject);
  });
}

/**
 * Start a server listening on a free local port
 *
 * @returns the port
 */
async function listen(server: http.Server | https.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

describe('TLS', () => {
  let dir: string;
  let certFile: string;
  let keyFile: string;
  // Whether a real certificate could be made (it needs the openssl command)
  let haveCertificate = false;

  before(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'analytics-query-tls-'));
    certFile = path.join(dir, 'cert.pem');
    keyFile = path.join(dir, 'key.pem');
    try {
      // A self-signed certificate for this machine, valid for a day
      execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
        '-keyout', keyFile, '-out', certFile, '-days', '1', '-subj', '/CN=localhost',
        '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'pipe' });
      haveCertificate = true;
    } catch {
      // Stand-ins, so the settings checks (which only read the files) still run
      writeFileSync(certFile, 'not a certificate');
      writeFileSync(keyFile, 'not a key');
    }
  });

  after(() => rmSync(dir, { recursive: true, force: true }));

  describe('the settings', () => {
    // What the settings checks say about these TLS settings
    const tlsProblems = (settings: { cert?: string, key?: string }): string[] => {
      const env = new AnalyticsQueryHarmonyEnv(path.resolve(__dirname, '../env-defaults'));
      env.analyticsQueryTlsCertFile = settings.cert ?? '';
      env.analyticsQueryTlsKeyFile = settings.key ?? '';
      return getValidationErrors(env)
        .filter((e) => e.property.startsWith('analyticsQueryTls'))
        .flatMap((e) => Object.values(e.constraints ?? {}));
    };

    it('accepts neither file, to serve HTTP', () => {
      expect(tlsProblems({})).to.eql([]);
    });

    it('accepts both files, when they can be read, to serve HTTPS', () => {
      expect(tlsProblems({ cert: certFile, key: keyFile })).to.eql([]);
    });

    it('rejects a certificate without a key', () => {
      expect(tlsProblems({ cert: certFile })).to.eql([
        'ANALYTICS_QUERY_TLS_KEY_FILE must be set when ANALYTICS_QUERY_TLS_CERT_FILE is: set both to serve HTTPS, or neither to serve HTTP']);
    });

    it('rejects a key without a certificate', () => {
      expect(tlsProblems({ key: keyFile })).to.eql([
        'ANALYTICS_QUERY_TLS_CERT_FILE must be set when ANALYTICS_QUERY_TLS_KEY_FILE is: set both to serve HTTPS, or neither to serve HTTP']);
    });

    it('rejects a certificate file that does not exist', () => {
      const missing = path.join(dir, 'missing.pem');
      expect(tlsProblems({ cert: missing, key: keyFile })).to.eql([
        `ANALYTICS_QUERY_TLS_CERT_FILE (${missing}) can't be read: ENOENT`]);
    });

    it('rejects a key file that does not exist', () => {
      const missing = path.join(dir, 'missing.pem');
      expect(tlsProblems({ cert: certFile, key: missing })).to.eql([
        `ANALYTICS_QUERY_TLS_KEY_FILE (${missing}) can't be read: ENOENT`]);
    });

    it('rejects a file that exists but cannot be read', function () {
      // root can read any file, whatever its mode
      if (process.getuid?.() === 0) this.skip();
      const unreadable = path.join(dir, 'unreadable.pem');
      writeFileSync(unreadable, 'secret');
      chmodSync(unreadable, 0o000);
      expect(tlsProblems({ cert: certFile, key: unreadable })).to.eql([
        `ANALYTICS_QUERY_TLS_KEY_FILE (${unreadable}) can't be read: EACCES`]);
    });

    it('rejects a path that is a directory, not a file', () => {
      const directory = path.join(dir, 'a-directory');
      mkdirSync(directory);
      expect(tlsProblems({ cert: directory, key: keyFile })).to.eql([
        `ANALYTICS_QUERY_TLS_CERT_FILE (${directory}) can't be read: EISDIR`]);
    });
  });

  describe('the server', () => {
    const db = fixtureDb();
    after(() => db.close());

    it('serves HTTPS with the certificate and key', async function () {
      if (!haveCertificate) this.skip(); // the openssl command isn't installed
      const server = createServer(createApp(db), { certFile, keyFile });
      try {
        const port = await listen(server);
        // Trusting only the test certificate, so this checks the server presents it
        const res = await get(`https://127.0.0.1:${port}/liveness`, { ca: readFileSync(certFile) });
        expect(res).to.eql({ status: 200, body: 'OK' });
      } finally {
        server.close();
      }
    });

    it('serves plain HTTP without them', async () => {
      const server = createServer(createApp(db), null);
      try {
        const port = await listen(server);
        expect(await get(`http://127.0.0.1:${port}/liveness`)).to.eql({ status: 200, body: 'OK' });
      } finally {
        server.close();
      }
    });
  });
});

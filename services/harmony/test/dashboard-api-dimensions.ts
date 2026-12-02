/* eslint-disable @typescript-eslint/no-explicit-any */
import { expect } from 'chai';
import { describe, it } from 'mocha';
import sinon from 'sinon';

import { rawSaveJob } from './helpers/jobs';
import { createUserWorkRecord } from './helpers/user-work';
import { rawSaveWorkItem } from './helpers/work-items';
import { truncateAll } from '../../../packages/util/test/helpers/db';
import {
  clearDashboardCache, getDashboardChainDetails, getDashboardChains, getDashboardCollections,
  getDashboardDownloadSiteDetails, getDashboardDownloadSites, getDashboardJobsByWorkItemStatus,
  getDashboardPodsHandler, getDashboardServiceDetails, getDashboardServices, getDashboardSummary,
  getDashboardUserDetails, getDashboardUsers,
} from '../app/frontends/dashboard-api';
import * as dashboardPods from '../app/frontends/dashboard-pods';
import { JobStatus } from '../app/models/job';
import * as services from '../app/models/services';
import { WorkItemStatus } from '../app/models/work-item-interface';
import { upsertWorkItemStats } from '../app/models/work-items-stats';
import db from '../app/util/db';
import { RequestValidationError } from '../app/util/errors';
import { WorkItemQueueType } from '../app/util/queue/queue';
import * as qf from '../app/util/queue/queue-factory';
import * as serviceImages from '../app/util/service-images';

const MINUTE = 60_000;
const SUBSETTER = 'ghcr.io/nasa/subsetter:1.0';
const REFORMATTER = 'ghcr.io/nasa/reformatter:2';

/**
 * Calls a dashboard API handler
 *
 * @param handler - the handler
 * @param query - the query parameters
 * @param params - the path parameters
 * @returns the JSON response, or the error passed to next
 */
async function call(
  handler: (req: any, res: any, next: any) => Promise<void>, query: Record<string, string> = {},
  params: Record<string, string> = {},
): Promise<{ body?: any, error?: any }> {
  const res = { json: sinon.stub() };
  const next = sinon.stub();
  await handler({ query, params, context: { logger: { info: sinon.stub() } } }, res, next);
  return next.called ? { error: next.firstCall.args[0] } : { body: res.json.firstCall.args[0] };
}

/**
 * Saves a job
 *
 * @param jobID - the job ID
 * @param fields - other job fields
 */
async function saveJob(jobID: string, fields: Record<string, unknown> = {}): Promise<void> {
  await rawSaveJob(db, {
    jobID, requestId: jobID, username: 'alice', status: JobStatus.RUNNING, isAsync: true,
    numInputGranules: 1, ignoreErrors: false, collectionIds: [], request: 'http://example.com',
    message: 'x', createdAt: new Date(), updatedAt: new Date(), ...fields,
  });
}

describe('dashboard API service chains, collections, pod durations, and download sites', function () {
  const sandbox = sinon.createSandbox();
  const recently = (minutesAgo: number): Date => new Date(Date.now() - minutesAgo * MINUTE);

  before(async function () {
    await truncateAll();
    sandbox.stub(serviceImages, 'getImageToServiceMap').returns({
      'nasa/subsetter': 'subsetter',
      'nasa/reformatter': 'reformatter',
    });
    // the service chains configured in services.yml, including one that has no work
    sandbox.stub(services, 'getServiceNames').returns(['chain-a', 'chain-b', 'chain-idle']);
    sandbox.stub(qf.getWorkSchedulerQueue(), 'getApproximateNumberOfMessages').resolves(0);
    sandbox.stub(qf.getQueueForType(WorkItemQueueType.SMALL_ITEM_UPDATE), 'getApproximateNumberOfMessages').resolves(0);
    sandbox.stub(qf.getQueueForType(WorkItemQueueType.LARGE_ITEM_UPDATE), 'getApproximateNumberOfMessages').resolves(0);

    await saveJob('alice-job', { username: 'alice', service_name: 'chain-a', collectionIds: ['C1-PROV'] });
    await saveJob('bob-job', { username: 'bob', service_name: 'chain-b', collectionIds: ['C2-PROV', 'C1-PROV'] });
    const item = (fields: Record<string, unknown>): Promise<unknown> =>
      rawSaveWorkItem(db, { workflowStepIndex: 1, ...fields } as any);
    await item({
      jobID: 'alice-job', serviceID: SUBSETTER, status: WorkItemStatus.SUCCESSFUL, duration: 3000, pod_duration: 2000,
      updatedAt: recently(10),
      download_stats: JSON.stringify([{ host: 'a.example.com', count: 2, bytes: 2048, sumMs: 400, maxMs: 300 }]),
    });
    await item({
      jobID: 'alice-job', serviceID: SUBSETTER, status: WorkItemStatus.WARNING, duration: 1000, pod_duration: 500,
      updatedAt: recently(10),
    });
    // a mass cancellation, which shouldn't count toward the throughput or durations
    for (let i = 0; i < 10; i++) {
      await item({ jobID: 'alice-job', serviceID: SUBSETTER, status: WorkItemStatus.CANCELED, duration: 99_000, pod_duration: 99_000, updatedAt: recently(10) });
    }
    await item({
      jobID: 'bob-job', serviceID: REFORMATTER, status: WorkItemStatus.SUCCESSFUL, duration: 2000, pod_duration: 1500,
      updatedAt: recently(5),
      download_stats: JSON.stringify([{ host: 'b.example.com', count: 1, bytes: 1000, sumMs: 100, maxMs: 100 }]),
    });
    // without a pod duration, e.g. failed by the work failer
    await item({
      jobID: 'bob-job', serviceID: SUBSETTER, status: WorkItemStatus.FAILED, duration: 500, updatedAt: recently(8),
      download_stats: JSON.stringify([{ host: 'a.example.com', count: 1, bytes: 0, sumMs: 50, maxMs: 50 }]),
    });

    // finished jobs: one that produced output in an hour, and one canceled after 16 hours
    await saveJob('alice-done', {
      username: 'alice', service_name: 'chain-a', collectionIds: ['C1-PROV'], status: JobStatus.SUCCESSFUL,
      createdAt: recently(100), updatedAt: recently(40),
    });
    await saveJob('bob-canceled', {
      username: 'bob', service_name: 'chain-b', collectionIds: ['C2-PROV'], status: JobStatus.CANCELED,
      createdAt: recently(1000), updatedAt: recently(40),
    });

    // live work: the same backlog for both services, which have different recent throughputs
    await createUserWorkRecord({ job_id: 'alice-job', service_id: SUBSETTER, username: 'alice', ready_count: 10, last_worked: recently(1) }).save(db);
    await createUserWorkRecord({ job_id: 'bob-job', service_id: REFORMATTER, username: 'bob', ready_count: 10, last_worked: recently(1) }).save(db);

    await db('run_watermarks').insert({ name: 'work_item_stats_update', last_run_at: recently(2 * 24 * 60) });
    await upsertWorkItemStats(db);
    clearDashboardCache();
  });

  after(async function () {
    sandbox.restore();
    clearDashboardCache();
    await truncateAll();
  });

  describe('the summary', function () {
    let body: any;
    before(async function () {
      ({ body } = await call(getDashboardSummary));
    });

    it('only counts successful and warning work items toward the throughput', function () {
      expect(body.totals.throughputPerMinute).to.equal(3 / (24 * 60));
    });

    it('counts the processed work items separately from the canceled ones', function () {
      expect(body.totals.total).to.equal(14);
      expect(body.totals.processed).to.equal(4);
    });

    it('reports the time on the pod separately from the total duration', function () {
      expect(body.totals.avgDurationMs).to.equal(Math.round((3000 + 1000 + 2000 + 500) / 4));
      expect(body.totals.avgPodDurationMs).to.equal(Math.round((2000 + 500 + 1500) / 3));
      expect(body.totals.avgOverheadMs).to.equal(body.totals.avgDurationMs - body.totals.avgPodDurationMs);
      expect(body.totals.maxPodDurationMs).to.equal(2000);
      expect(body.series.reduce((n: number, p: any) => n + (p.avgPodDurationMs === null ? 0 : 1), 0)).to.be.greaterThan(0);
    });

    it('estimates the system backlog clears when the slowest service\'s does, not from the pooled throughput', function () {
      const clears = body.services.map((s: any) => s.live.backlogClearEstimateMs);
      expect(body.live.backlogClearEstimateMs).to.equal(Math.max(...clears));
      // the reformatter completed less recently, so takes longest
      const reformatter = body.services.find((s: any) => s.name === 'reformatter');
      expect(body.live.backlogClearEstimateMs).to.equal(reformatter.live.backlogClearEstimateMs);
      const pooled = Math.round(body.live.backlogComputeEstimateMs / body.live.recentComputeRate);
      expect(body.live.backlogClearEstimateMs).to.be.greaterThan(pooled);
    });

    it('reports job durations as percentiles, and separately for the jobs that produced output', function () {
      expect(body.jobs.async.count).to.equal(2);
      expect(body.jobs.async.avgDurationMs).to.equal(Math.round((60 + 960) * MINUTE / 2));
      expect(body.jobs.async.successful).to.eql({ count: 1, avgDurationMs: 60 * MINUTE });
      expect(body.jobs.async.p50DurationMs).to.be.within(0, 960 * MINUTE);
      expect(body.jobs.async.p95DurationMs).to.be.within(body.jobs.async.p50DurationMs, 960 * MINUTE);
    });

    it('leaves canceled work items out of the services\' trends', function () {
      const subsetter = body.services.find((s: any) => s.name === 'subsetter');
      expect(subsetter.spark.reduce((a: number, b: number) => a + b, 0)).to.equal(3);
    });
  });

  describe('service chains', function () {
    it('lists every configured service chain with its work, jobs, and live work', async function () {
      const { body } = await call(getDashboardChains);
      expect(body.chains.map((c: any) => [c.name, c.processed, c.jobs.total, c.live.ready, c.isIdle])).to.eql([
        ['chain-a', 2, 1, 10, false], ['chain-b', 2, 1, 10, false], ['chain-idle', 0, 0, 0, true],
      ]);
      expect(body.totalChains).to.equal(3);
      expect(body.idleHidden).to.equal(0);
    });

    it('leaves out the idle service chains before limiting the rest, and counts them', async function () {
      const { body } = await call(getDashboardChains, { hideIdle: 'true', sort: 'name', dir: 'desc', limit: '1' });
      expect(body.chains.map((c: any) => c.name)).to.eql(['chain-b']);
      expect(body.totalChains).to.equal(2);
      expect(body.idleHidden).to.equal(1);
    });

    it('only lists the configured service chains with no work when not narrowed to a service, user, or collection', async function () {
      const { body: filtered } = await call(getDashboardChains, { filter: 'idle' });
      expect(filtered.chains.map((c: any) => c.name)).to.eql(['chain-idle']);
      for (const query of [{ user: 'alice' }, { service: 'subsetter' }, { collection: 'C1-PROV' }]) {
        const { body } = await call(getDashboardChains, query);
        expect(body.chains.map((c: any) => c.name)).to.not.include('chain-idle');
      }
    });

    it('only includes the work for a collection, matching jobs with several collections', async function () {
      const { body: c2 } = await call(getDashboardChains, { collection: 'C2-PROV' });
      expect(c2.chains.map((c: any) => c.name)).to.eql(['chain-b']);
      const { body: c1 } = await call(getDashboardChains, { collection: 'C1-PROV' });
      expect(c1.chains.map((c: any) => c.name).sort()).to.eql(['chain-a', 'chain-b']);
      // the canceled job only had C2-PROV
      expect(c1.chains.find((c: any) => c.name === 'chain-b').jobs.total).to.equal(0);
    });

    it('breaks a service chain down by service, user, and collection', async function () {
      const { body } = await call(getDashboardChainDetails, {}, { name: 'chain-b' });
      expect(body.services.map((s: any) => [s.name, s.processed]).sort()).to.eql([['reformatter', 1], ['subsetter', 1]]);
      expect(body.users.map((u: any) => u.name)).to.eql(['bob']);
      expect(body.collections.map((c: any) => c.name)).to.eql(['C1-PROV,C2-PROV']);
      expect(body.jobs.counts.canceled).to.equal(1);
      expect(body.live.ready).to.equal(10);
    });

    it('allows the service chain of work from before chains were recorded', async function () {
      const { body, error } = await call(getDashboardChainDetails, {}, { name: '' });
      expect(error).to.be.undefined;
      expect(body.totals.total).to.equal(0);
    });

    it('sorts by name', async function () {
      const { body } = await call(getDashboardChains, { sort: 'name', dir: 'desc' });
      expect(body.chains.map((c: any) => c.name)).to.eql(['chain-idle', 'chain-b', 'chain-a']);
    });
  });

  describe('services', function () {
    it('lists every service unfiltered, with duration percentiles', async function () {
      const { body } = await call(getDashboardServices);
      const subsetter = body.services.find((s: any) => s.name === 'subsetter');
      expect(subsetter.processed).to.equal(3);
      expect(subsetter.p95DurationMs).to.be.a('number');
    });

    it('only includes the work of a collection or service chain', async function () {
      const { body: c2 } = await call(getDashboardServices, { collection: 'C2-PROV' });
      expect(c2.services.map((s: any) => [s.name, s.processed]).sort()).to.eql([['reformatter', 1], ['subsetter', 1]]);
      const { body: chainA } = await call(getDashboardServices, { chain: 'chain-a' });
      expect(chainA.services.map((s: any) => [s.name, s.processed, s.live.ready])).to.eql([['subsetter', 2, 10]]);
      expect(chainA.services[0].p95DurationMs).to.be.undefined;
    });

    it('breaks a service\'s work down by service chain, and omits what isn\'t kept by collection', async function () {
      const { body } = await call(getDashboardServiceDetails, { collection: 'C1-PROV' }, { name: 'subsetter' });
      expect(body.chains.map((c: any) => [c.name, c.processed]).sort()).to.eql([['chain-a', 2], ['chain-b', 1]]);
      expect(body.histogram).to.be.null;
      expect(body.failureCategories).to.be.null;
    });
  });

  describe('users', function () {
    it('only includes the work of a service chain', async function () {
      const { body } = await call(getDashboardUsers, { chain: 'chain-b' });
      expect(body.users.map((u: any) => [u.username, u.processed, u.jobs.total])).to.eql([['bob', 2, 1]]);
    });

    it('breaks a user\'s work down by service chain and service', async function () {
      const { body } = await call(getDashboardUserDetails, {}, { name: 'alice' });
      expect(body.chains.map((c: any) => [c.name, c.processed])).to.eql([['chain-a', 2]]);
      expect(body.services.map((s: any) => [s.name, s.processed])).to.eql([['subsetter', 2]]);
      expect(body.totals.avgPodDurationMs).to.equal(Math.round((2000 + 500) / 2));
    });
  });

  describe('collections', function () {
    it('lists the collections with the most work items, counting multi-collection work for each', async function () {
      const { body } = await call(getDashboardCollections);
      expect(body.collections).to.eql([
        { collection: 'C1-PROV', workItems: 14 }, { collection: 'C2-PROV', workItems: 2 },
      ]);
    });
  });

  describe('jobs by work item status', function () {
    it('only includes the jobs of a service chain or collection', async function () {
      const { body } = await call(getDashboardJobsByWorkItemStatus, { status: 'successful', chain: 'chain-b' });
      expect(body.jobs.map((j: any) => j.jobID)).to.eql(['bob-job']);
      const { body: c2 } = await call(getDashboardJobsByWorkItemStatus, { status: 'successful', collection: 'C2-PROV' });
      expect(c2.jobs.map((j: any) => j.jobID)).to.eql(['bob-job']);
    });
  });

  describe('download sites', function () {
    it('lists the download sites with their downloads, the work items that used them, and their services', async function () {
      const { body } = await call(getDashboardDownloadSites);
      expect(body.sites.map((s: any) => s.host)).to.eql(['a.example.com', 'b.example.com']);
      const a = body.sites[0];
      expect(a).to.include({ downloads: 3, bytes: 2048, avgDownloadMs: 150, maxDownloadMs: 300, workItems: 2, successRate: 0.5 });
      expect(a.bytesPerSecond).to.equal(2048 / 0.45);
      expect(a.services).to.eql(['subsetter']);
    });

    it('only includes the downloads of a service', async function () {
      const { body } = await call(getDashboardDownloadSites, { service: 'reformatter' });
      expect(body.sites.map((s: any) => s.host)).to.eql(['b.example.com']);
    });

    it('has the details of a download site', async function () {
      const { body } = await call(getDashboardDownloadSiteDetails, {}, { name: 'a.example.com' });
      expect(body.totals.downloads).to.equal(3);
      expect(body.series.reduce((sum: number, p: any) => sum + p.downloads, 0)).to.equal(3);
      expect(body.services.map((s: any) => [s.name, s.downloads])).to.eql([['subsetter', 3]]);
    });
  });

  describe('pods', function () {
    const pod = (name: string, phase: string, fields: Record<string, any> = {}): any => ({
      metadata: {
        name, labels: { 'pod-template-hash': 'abc12' },
        ownerReferences: [{ kind: 'ReplicaSet', name: 'subsetter-1-0-abc12' }], ...fields.metadata,
      },
      spec: { containers: [{ name: 'worker', image: SUBSETTER }, { name: 'manager', image: 'service-runner:1' }] },
      status: { phase, startTime: recently(30), containerStatuses: [{ ready: phase === 'Running', restartCount: 0 }], ...fields.status },
    });
    let stubs: sinon.SinonStub[] = [];
    const stubK8s = (pods: any[], autoscalers: any[] | Error): void => {
      stubs = [
        sandbox.stub(dashboardPods.exportedForTesting, 'listPods').resolves(pods),
        autoscalers instanceof Error
          ? sandbox.stub(dashboardPods.exportedForTesting, 'listAutoscalers').rejects(autoscalers)
          : sandbox.stub(dashboardPods.exportedForTesting, 'listAutoscalers').resolves(autoscalers),
      ];
    };
    afterEach(function () {
      stubs.forEach((stub) => stub.restore());
      clearDashboardCache();
    });

    describe('with pods being scaled down and replaced', function () {
      let body: any;
      before(async function () {
        stubK8s([
          pod('subsetter-1', 'Running', {
            status: {
              containerStatuses: [
                // restarted 5 minutes ago, and an hour ago
                { ready: true, restartCount: 3, lastState: { terminated: { reason: 'OOMKilled', finishedAt: recently(5) } } },
                { ready: true, restartCount: 1, lastState: { terminated: { reason: 'Completed', finishedAt: recently(60) } } },
              ],
            },
          }),
          pod('subsetter-2', 'Pending', { status: { containerStatuses: [{ ready: false, restartCount: 0, state: { waiting: { reason: 'ContainerCreating' } } }] } }),
          // still reported as Running while it terminates
          pod('subsetter-3', 'Running', { metadata: { deletionTimestamp: recently(1) } }),
          {
            metadata: { name: 'work-updater-1', labels: { name: 'work-updater' } },
            spec: { containers: [{ name: 'work-updater', image: 'harmony/work-updater:1' }] },
            status: { phase: 'Running', containerStatuses: [{ ready: true, restartCount: 0 }] },
          },
        ], [
          { spec: { scaleTargetRef: { kind: 'Deployment', name: 'subsetter-1-0' }, minReplicas: 1, maxReplicas: 400 }, status: { currentReplicas: 2, desiredReplicas: 2 } },
          { spec: { scaleTargetRef: { kind: 'Deployment', name: 'other' }, maxReplicas: 8 }, status: { desiredReplicas: 1 } },
        ]);
        ({ body } = await call(getDashboardPodsHandler));
      });

      it('groups the pods by service, from the image of their worker container', function () {
        expect(body.available).to.be.true;
        expect(body.services.map((g: any) => g.name)).to.eql(['subsetter']);
        expect(body.supportServices.map((g: any) => g.name)).to.eql(['work-updater']);
      });

      it('counts terminating pods separately from the running ones', function () {
        expect(body.services[0]).to.include({ total: 3, running: 1, pending: 1, terminating: 1, ready: 1 });
      });

      it('includes the replicas the autoscalers of the service\'s deployments want', function () {
        expect(body.services[0].deployments).to.eql(['subsetter-1-0']);
        expect(body.services[0].replicas).to.eql({ current: 2, desired: 2, min: 1, max: 400 });
      });

      it('only counts recent container restarts, with the reasons the containers stopped', function () {
        expect(body.services[0].recentRestarts).to.equal(1);
        expect(body.services[0].recentRestartReasons).to.eql({ OOMKilled: 1 });
        expect(body.recentRestartMs).to.equal(15 * MINUTE);
      });

      it('summarizes the pods without listing each one', function () {
        expect(body.services[0]).to.not.have.property('pods');
        expect(body.services[0].oldestAgeMs).to.be.within(30 * MINUTE - 5000, 30 * MINUTE + 60_000);
      });
    });

    it('still shows the pods when the autoscalers can\'t be read', async function () {
      stubK8s([pod('subsetter-1', 'Running')], new Error('forbidden'));
      const { body } = await call(getDashboardPodsHandler);
      expect(body.available).to.be.true;
      expect(body.services[0]).to.include({ running: 1, replicas: null });
    });

    it('says when pod information is not available', async function () {
      stubs = [
        sandbox.stub(dashboardPods.exportedForTesting, 'listPods').rejects(new Error('no kubeconfig')),
        sandbox.stub(dashboardPods.exportedForTesting, 'listAutoscalers').resolves([]),
      ];
      const { body } = await call(getDashboardPodsHandler);
      expect(body.available).to.be.false;
      expect(body.reason).to.include('no kubeconfig');
      expect(body.services).to.eql([]);
    });
  });

  describe('validation', function () {
    it('rejects an overly long collection', async function () {
      const { error } = await call(getDashboardChains, { collection: 'C'.repeat(256) });
      expect(error).to.be.instanceOf(RequestValidationError);
    });
  });
});

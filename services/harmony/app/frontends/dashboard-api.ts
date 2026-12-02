import { NextFunction, Response } from 'express';
import { LRUCache } from 'lru-cache';

import { sanitizeImage } from '@harmony/util/string';

import { DashboardQueues, getSystemQueueMetrics } from './dashboard';
import { getDashboardPods } from './dashboard-pods';
import {
  bucketCount, Dimension, DimensionTotals, DownloadTotals, estimatePercentile, getDimensionTotals,
  getDownloadTotals, getFailureCategories, getJobsWithWorkItemStatus, getJobTotals,
  getLongestRunningJobs, getServiceIdsInRange, getServiceSeries, getServiceTotals, getStatsLastUpdated,
  getStatusSeries, getTopCollections, hasDimensionFilters, JobTotals, MAX_SPARKLINE_BUCKETS, ServiceStatusTotals,
  MS_PER_MINUTE, previousRange, resolveRange, StatsFilters, StatsRange, withMaxBuckets, WorkItemMetrics,
} from '../models/dashboard-stats';
import HarmonyRequest from '../models/harmony-request';
import { getServiceNames } from '../models/services';
import { DEFAULT_EXPECTED_DURATION_MS, getLiveWork, LiveWork, LiveWorkGroup, LiveWorkRow } from '../models/user-work';
import { DURATION_BUCKET_UPPER_BOUNDS_MS, JOB_DURATION_BUCKET_UPPER_BOUNDS_MS } from '../models/work-items-stats';
import db, { Transaction } from '../util/db';
import env from '../util/env';
import { RequestValidationError } from '../util/errors';
import { keysToLowerCase } from '../util/object';
import { getImageToServiceMap, getServiceName } from '../util/service-images';

// The JSON API behind the admin dashboard page (/admin/dashboard/api/*). Every response is built
// from the aggregate stats tables and user_work (see models/dashboard-stats.ts), runs in a read
// only transaction with a statement timeout, and is cached for DASHBOARD_CACHE_TTL_MS.
//
// Work items are broken down by service, user, service chain (the job's service_name - the chain
// of services configured in services.yml that the job's request was given to), and collection.

// The versions of the dashboard API's response formats. Like /admin/dashboard, requests may pin a
// version with the version query parameter, and get the current version if they don't. Add a
// version (and keep serving the old ones) when a response format changes incompatibly.
export const CURRENT_DASHBOARD_API_VERSION = '1';
const SUPPORTED_DASHBOARD_API_VERSIONS = ['1'];

const DEFAULT_RANGE = '24h';
// The current throughput, used to estimate how long backlogs take to clear, is measured over the
// complete minutes of stats in this window
const THROUGHPUT_WINDOW_MS = 15 * 60_000;
const STATUSES = ['successful', 'failed', 'canceled', 'warning'] as const;
type Status = typeof STATUSES[number];
type StatusCounts = Record<Status, number>;

const DEFAULT_USER_LIMIT = 25;
const MAX_USER_LIMIT = 500;
const MAX_DETAIL_ROWS = 25;
const MAX_FAILURE_CATEGORIES = 15;
const DEFAULT_RUNNING_JOBS_LIMIT = 10;
const MAX_RUNNING_JOBS_LIMIT = 100;
const DEFAULT_STATUS_JOBS_LIMIT = 25;
const MAX_STATUS_JOBS_LIMIT = 100;
const MAX_COLLECTIONS = 200;
const MAX_DOWNLOAD_SITES = 200;
// running jobs that haven't been updated for this long are counted as stalled
const STALLED_JOB_MS = 60 * 60 * 1000;
// The job statuses whose durations are reported as the successful job durations
const SUCCESSFUL_JOB_STATUSES = ['successful', 'complete_with_errors'];

// A work item summary for a range, for any grouping (the whole system, a service, a user, ...)
interface WorkItemSummary {
  counts: StatusCounts;
  // every work item, including canceled ones
  total: number;
  // the work items that were processed: successful, warning, and failed - not canceled
  processed: number;
  // successful / (successful + failed) - canceled and warning work items don't count either way
  successRate: number | null;
  // successful and warning work items per minute - failed and canceled ones produced no output
  throughputPerMinute: number;
  // the total duration: from when the service pod pulled the work item to when its update was
  // processed, so including the time the update waited in the update queue
  avgDurationMs: number | null;
  // only available for service level stats, which have duration histograms
  p50DurationMs?: number | null;
  p95DurationMs?: number | null;
  maxDurationMs: number | null;
  // the time the service pod reported spending on the work item, and the average of the rest of
  // the total duration (communicating with the pod, the update queue, and processing the update)
  avgPodDurationMs: number | null;
  maxPodDurationMs: number | null;
  avgOverheadMs: number | null;
  // the summed duration of every work item with a duration - a proxy for the compute time used
  computeMs: number;
  // retry attempts by every work item, including failed ones that used up their retries
  retries: number;
  // retry attempts by work items that went on to succeed, and the share of those work items'
  // attempts that were retries - the same measures as /admin/retry-stats
  successfulRetries: number;
  successfulRetryRate: number | null;
  itemsSizeMb: number;
}

// Live work as returned by the API
interface LiveWorkSummary {
  ready: number;
  running: number;
  oldestReadyWaitMs: number | null;
  // The backlog is the work not started yet (the ready work items). Its estimated compute time, and
  // how many of its work items had no duration to estimate from (see LiveWork in user-work.ts).
  backlogComputeEstimateMs: number;
  backlogDefaultEstimateCount: number;
  // the compute throughput over the last THROUGHPUT_WINDOW_MS: the summed duration of the work items
  // completed then, per ms - i.e. the average number of work items in progress at once
  recentComputeRate: number;
  // the estimated wall clock time to clear the backlog at the recent compute throughput: 0 with no
  // backlog, and null with a backlog but no recent throughput to estimate from. For work spanning
  // several services, the longest of the services' estimates - see summarizeLiveAcrossServices.
  backlogClearEstimateMs: number | null;
}

// The finished jobs of a mode (sync or async) for a range
interface JobModeSummary {
  count: number;
  avgDurationMs: number | null;
  maxDurationMs: number | null;
  // estimated from the job duration histogram
  p50DurationMs: number | null;
  p95DurationMs: number | null;
  // the jobs that produced output (successful or complete_with_errors) - failed and canceled jobs
  // can run for a long time before failing or being canceled, which skews the overall average
  successful: { count: number, avgDurationMs: number | null };
}

// A finished job summary for a range
interface JobSummary {
  counts: Record<string, number>;
  total: number;
  sync: JobModeSummary;
  async: JobModeSummary;
  granules: number;
  inputSizeMb: number;
  outputSizeMb: number;
}

// Response caching, keyed by endpoint and query parameters. The promise is cached, so concurrent
// requests for the same data share a single set of queries.
let cache: LRUCache<string, Promise<unknown>> | undefined;

/**
 * Clears the response cache (for tests)
 */
export function clearDashboardCache(): void {
  cache?.clear();
}

/**
 * Gets a cached response, or builds and caches it
 *
 * @param key - the cache key
 * @param build - builds the response
 * @returns the response
 */
async function cached<T>(key: string, build: () => Promise<T>): Promise<T> {
  if (env.dashboardCacheTtlMs <= 0) {
    return build();
  }
  cache ??= new LRUCache({ max: 200, ttl: env.dashboardCacheTtlMs });
  let result = cache.get(key) as Promise<T> | undefined;
  if (!result) {
    result = build();
    cache.set(key, result);
    // never cache failures
    result.catch(() => cache.delete(key));
  }
  return result;
}

/**
 * Runs the queries for a dashboard response in a read only transaction, with a statement timeout
 * on Postgres so a slow dashboard query can never tie up the database
 *
 * @param fn - runs the queries
 * @returns the result of fn
 */
async function readOnly<T>(fn: (trx: Transaction) => Promise<T>): Promise<T> {
  return db.transaction(async (trx) => {
    if (trx.client.config.client === 'pg') {
      await trx.raw('SET TRANSACTION READ ONLY');
      await trx.raw(`SET LOCAL statement_timeout = ${Math.floor(env.dashboardQueryTimeoutMs)}`);
    }
    return fn(trx);
  });
}

/**
 * Parses an ISO-8601 timestamp query parameter
 *
 * @param value - the parameter value
 * @param name - the parameter name
 * @returns the date
 * @throws RequestValidationError if the value isn't a valid timestamp
 */
function parseTimestamp(value: unknown, name: string): Date {
  const date = new Date(String(value));
  if (Number.isNaN(date.getTime())) {
    throw new RequestValidationError(`${name} must be a valid ISO-8601 timestamp.`);
  }
  return date;
}

/**
 * Parses the range query parameters: either range (a preset like 24h, the default) or start and end
 *
 * @param query - the query parameters, with lower cased keys
 * @param now - the current time
 * @returns the resolved range
 * @throws RequestValidationError if the parameters are invalid
 */
function parseRange(query: Record<string, unknown>, now: Date): StatsRange {
  if (query.start !== undefined || query.end !== undefined) {
    if (query.range !== undefined) {
      throw new RequestValidationError('range and start/end are mutually exclusive.');
    }
    return resolveRange({
      start: parseTimestamp(query.start, 'start'),
      end: query.end === undefined ? now : parseTimestamp(query.end, 'end'),
    }, now, env.workItemsStatsMinuteRetentionDays);
  }
  return resolveRange(
    { preset: String(query.range ?? DEFAULT_RANGE) }, now, env.workItemsStatsMinuteRetentionDays);
}

/**
 * Parses a positive integer limit query parameter
 *
 * @param value - the parameter value
 * @param defaultValue - the value to use if the parameter wasn't given
 * @param max - the maximum allowed value
 * @returns the limit
 * @throws RequestValidationError if the value isn't a positive integer of at most max
 */
function parseLimit(value: unknown, defaultValue: number, max: number): number {
  if (value === undefined) {
    return defaultValue;
  }
  const limit = Number(value);
  if (!Number.isInteger(limit) || limit < 1 || limit > max) {
    throw new RequestValidationError(`limit must be an integer from 1 to ${max}.`);
  }
  return limit;
}

/**
 * Gets the dashboard API version a request asks for
 *
 * @param value - the version query parameter
 * @returns the version, or the current version if none was given
 * @throws RequestValidationError if the version is not supported
 */
function parseVersion(value: unknown): string {
  if (value === undefined) {
    return CURRENT_DASHBOARD_API_VERSION;
  }
  const version = String(value).toLowerCase();
  if (!SUPPORTED_DASHBOARD_API_VERSIONS.includes(version)) {
    throw new RequestValidationError(
      `Invalid API version. Supported versions are: ${SUPPORTED_DASHBOARD_API_VERSIONS.join(', ')}`);
  }
  return version;
}

/**
 * Gets a cache key for a request's query parameters
 *
 * @param prefix - the endpoint
 * @param query - the query parameters, with lower cased keys
 * @returns the key
 */
function cacheKey(prefix: string, query: Record<string, unknown>): string {
  const params = Object.keys(query).sort().map((k) => `${k}=${String(query[k])}`);
  // the version is part of the key so that each version's responses are cached separately
  return `${prefix}?${params.join('&')}`;
}

/**
 * Serializes a range for a response
 *
 * @param range - the range
 * @returns the range as JSON
 */
function rangeJson(range: StatsRange): object {
  return {
    start: range.start.toISOString(),
    end: range.end.toISOString(),
    granularity: range.granularity,
    bucketMs: range.bucketMs,
  };
}

/**
 * Gets how much of a range has already happened, used to compute rates: a preset range with hourly
 * granularity includes the rest of the current hour
 *
 * @param range - the range
 * @param now - the current time
 * @returns the elapsed length of the range in ms (at least a minute)
 */
function elapsedMs(range: StatsRange, now: Date): number {
  return Math.max(60_000, Math.min(range.end.getTime(), now.getTime()) - range.start.getTime());
}

/**
 * Returns zero counts for every status
 *
 * @returns the counts
 */
function emptyCounts(): StatusCounts {
  return { successful: 0, failed: 0, canceled: 0, warning: 0 };
}

/**
 * Computes a success rate. Canceled and warning work items count neither for nor against it.
 *
 * @param counts - the status counts
 * @returns the success rate between 0 and 1, or null if there were no successes or failures
 */
function successRate(counts: StatusCounts): number | null {
  const denominator = counts.successful + counts.failed;
  return denominator === 0 ? null : counts.successful / denominator;
}

// The combined metrics of a set of work item stats rows
interface AccumulatedMetrics {
  counts: StatusCounts;
  durationCount: number;
  sumDuration: number;
  maxDuration: number;
  podDurationCount: number;
  sumPodDuration: number;
  maxPodDuration: number;
  retries: number;
  successfulRetries: number;
  itemsSize: number;
  // the combined duration histogram, if the rows have them
  buckets?: number[];
}

/**
 * Combines the metrics of work item stats rows
 *
 * @param rows - the rows, each for a single status
 * @returns the combined metrics
 */
function accumulateMetrics(rows: (WorkItemMetrics & { status: string })[]): AccumulatedMetrics {
  const result: AccumulatedMetrics = {
    counts: emptyCounts(), durationCount: 0, sumDuration: 0, maxDuration: 0, podDurationCount: 0,
    sumPodDuration: 0, maxPodDuration: 0, retries: 0, successfulRetries: 0, itemsSize: 0,
  };
  for (const row of rows) {
    if ((STATUSES as readonly string[]).includes(row.status)) {
      result.counts[row.status as Status] += row.count;
    }
    result.durationCount += row.duration_count;
    result.sumDuration += row.sum_duration_ms;
    result.maxDuration = Math.max(result.maxDuration, row.max_duration_ms);
    result.podDurationCount += row.pod_duration_count ?? 0;
    result.sumPodDuration += row.sum_pod_duration_ms ?? 0;
    result.maxPodDuration = Math.max(result.maxPodDuration, row.max_pod_duration_ms ?? 0);
    result.retries += row.retry_count;
    if (row.status === 'successful') {
      result.successfulRetries += row.retry_count;
    }
    result.itemsSize += row.sum_items_size;
    if (row.buckets) {
      result.buckets ??= row.buckets.map(() => 0);
      for (let i = 0; i < row.buckets.length; i++) {
        result.buckets[i] += row.buckets[i];
      }
    }
  }
  return result;
}

/**
 * Gets the average duration of accumulated metrics, and the average of the pod's part of it
 *
 * @param m - the metrics
 * @returns the averages, null where there are no durations
 */
function averageDurations(m: AccumulatedMetrics): {
  avgDurationMs: number | null, avgPodDurationMs: number | null, avgOverheadMs: number | null
} {
  const avgDurationMs = m.durationCount > 0 ? Math.round(m.sumDuration / m.durationCount) : null;
  const avgPodDurationMs = m.podDurationCount > 0 ? Math.round(m.sumPodDuration / m.podDurationCount) : null;
  return {
    avgDurationMs,
    avgPodDurationMs,
    avgOverheadMs: avgDurationMs !== null && avgPodDurationMs !== null
      ? Math.max(0, avgDurationMs - avgPodDurationMs) : null,
  };
}

/**
 * Summarizes aggregated work item stats rows
 *
 * @param rows - the rows, each for a single status
 * @param range - the range they are for
 * @param now - the current time
 * @returns the summary
 */
function summarizeWorkItems(
  rows: (WorkItemMetrics & { status: string })[], range: StatsRange, now: Date,
): WorkItemSummary {
  const m = accumulateMetrics(rows);
  const total = STATUSES.reduce((sum, s) => sum + m.counts[s], 0);
  const summary: WorkItemSummary = {
    counts: m.counts,
    total,
    processed: m.counts.successful + m.counts.warning + m.counts.failed,
    successRate: successRate(m.counts),
    throughputPerMinute: (m.counts.successful + m.counts.warning) / (elapsedMs(range, now) / 60_000),
    ...averageDurations(m),
    maxDurationMs: m.durationCount > 0 ? m.maxDuration : null,
    maxPodDurationMs: m.podDurationCount > 0 ? m.maxPodDuration : null,
    computeMs: m.sumDuration,
    retries: m.retries,
    successfulRetries: m.successfulRetries,
    // each successful work item was attempted once plus once per retry
    successfulRetryRate: m.counts.successful > 0
      ? m.successfulRetries / (m.counts.successful + m.successfulRetries) : null,
    itemsSizeMb: m.itemsSize,
  };
  if (m.buckets) {
    summary.p50DurationMs = estimatePercentile(m.buckets, m.maxDuration, 0.5);
    summary.p95DurationMs = estimatePercentile(m.buckets, m.maxDuration, 0.95);
  }
  return summary;
}

/**
 * Summarizes finished job stats rows
 *
 * @param rows - the rows
 * @returns the summary
 */
function summarizeJobs(rows: JobTotals[]): JobSummary {
  const counts: Record<string, number> = {
    successful: 0, complete_with_errors: 0, failed: 0, canceled: 0,
  };
  const newMode = (): { count: number, sum: number, max: number, buckets: number[], okCount: number, okSum: number } => ({
    count: 0, sum: 0, max: 0, buckets: JOB_DURATION_BUCKET_UPPER_BOUNDS_MS.map(() => 0).concat([0]), okCount: 0, okSum: 0,
  });
  const modes = { sync: newMode(), async: newMode() };
  let granules = 0;
  let inputSize = 0;
  let outputSize = 0;
  for (const row of rows) {
    counts[row.status] = (counts[row.status] ?? 0) + row.count;
    const mode = row.is_async ? modes.async : modes.sync;
    mode.count += row.count;
    mode.sum += row.sum_duration_ms;
    mode.max = Math.max(mode.max, row.max_duration_ms);
    row.buckets?.forEach((b, i) => { mode.buckets[i] += b; });
    if (SUCCESSFUL_JOB_STATUSES.includes(row.status)) {
      mode.okCount += row.count;
      mode.okSum += row.sum_duration_ms;
    }
    granules += row.sum_granules;
    inputSize += row.sum_input_size;
    outputSize += row.sum_output_size;
  }
  const modeSummary = (m: ReturnType<typeof newMode>): JobModeSummary => ({
    count: m.count,
    avgDurationMs: m.count > 0 ? Math.round(m.sum / m.count) : null,
    maxDurationMs: m.count > 0 ? m.max : null,
    // rows aggregated before the job duration histogram existed have no buckets, so the
    // percentiles cover only the jobs that have them
    p50DurationMs: estimatePercentile(m.buckets, m.max, 0.5, JOB_DURATION_BUCKET_UPPER_BOUNDS_MS),
    p95DurationMs: estimatePercentile(m.buckets, m.max, 0.95, JOB_DURATION_BUCKET_UPPER_BOUNDS_MS),
    successful: { count: m.okCount, avgDurationMs: m.okCount > 0 ? Math.round(m.okSum / m.okCount) : null },
  });
  return {
    counts,
    total: modes.sync.count + modes.async.count,
    sync: modeSummary(modes.sync),
    async: modeSummary(modes.async),
    granules,
    inputSizeMb: inputSize,
    outputSizeMb: outputSize,
  };
}

/**
 * Gets the range the current throughput is measured over: the THROUGHPUT_WINDOW_MS of per-minute
 * stats ending a minute before the start of the current minute - the most recent minute may not
 * have been fully aggregated by the cron service yet.
 *
 * @param now - the current time
 * @returns the range
 */
function throughputRange(now: Date): StatsRange {
  const end = Math.floor(now.getTime() / 60_000) * 60_000 - 60_000;
  return {
    start: new Date(end - THROUGHPUT_WINDOW_MS), end: new Date(end), granularity: 'minute', bucketMs: THROUGHPUT_WINDOW_MS,
  };
}

/**
 * Sums the compute time (work item durations) of stats rows
 *
 * @param rows - the rows
 * @returns the summed duration in ms
 */
function computeOf(rows: WorkItemMetrics[] | undefined): number {
  return (rows ?? []).reduce((sum, r) => sum + r.sum_duration_ms, 0);
}

/**
 * Combines live work rows of a single service, and estimates how long their backlog takes to clear
 * at the service's recent throughput
 *
 * @param rows - the rows
 * @param now - the current time
 * @param recentComputeMs - the compute time of the work items completed in the throughput window
 * for the same grouping as the rows
 * @returns the combined live work
 */
function summarizeLiveWork(rows: LiveWork[], now: Date, recentComputeMs: number): LiveWorkSummary {
  let ready = 0;
  let running = 0;
  let oldest: number | null = null;
  let backlogComputeEstimateMs = 0;
  let backlogDefaultEstimateCount = 0;
  for (const row of rows) {
    ready += row.ready;
    running += row.running;
    backlogComputeEstimateMs += row.readyEstimateMs;
    backlogDefaultEstimateCount += row.readyDefaultEstimateCount;
    if (row.oldestReadyLastWorked) {
      const t = row.oldestReadyLastWorked.getTime();
      oldest = oldest === null ? t : Math.min(oldest, t);
    }
  }
  const recentComputeRate = recentComputeMs / THROUGHPUT_WINDOW_MS;
  let backlogClearEstimateMs: number | null = 0;
  if (backlogComputeEstimateMs > 0) {
    backlogClearEstimateMs = recentComputeRate > 0 ? Math.round(backlogComputeEstimateMs / recentComputeRate) : null;
  }
  return {
    ready,
    running,
    oldestReadyWaitMs: oldest === null ? null : Math.max(0, now.getTime() - oldest),
    backlogComputeEstimateMs,
    backlogDefaultEstimateCount,
    recentComputeRate,
    backlogClearEstimateMs,
  };
}

/**
 * Groups rows by the service name of their service_id (an image)
 *
 * @param rows - the rows
 * @param imageToServiceMap - the map from images to service names
 * @returns the rows for each service name
 */
function groupByServiceName<T extends { service_id?: string }>(
  rows: T[], imageToServiceMap: Record<string, string>,
): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const name = getServiceName(imageToServiceMap, row.service_id);
    if (!groups.has(name)) {
      groups.set(name, []);
    }
    groups.get(name).push(row);
  }
  return groups;
}

/**
 * Combines live work rows that may span several services. Each service works off its own backlog
 * on its own pods at its own throughput, in parallel with the others, so the backlog as a whole
 * clears when the slowest service's does: the estimate is the longest of the services' estimates
 * (null if any service with a backlog has no recent throughput to estimate from) - not the
 * combined backlog over the combined throughput, which a fast service would make look quicker
 * than the slowest service alone.
 *
 * @param rows - the rows, each with a service_id
 * @param recent - the stats rows of the work items completed in the throughput window for the same
 * grouping as the rows, each with a service_id
 * @param now - the current time
 * @returns the combined live work
 */
function summarizeLiveAcrossServices(
  rows: LiveWorkRow[], recent: (WorkItemMetrics & { service_id?: string })[], now: Date,
): LiveWorkSummary {
  const imageToServiceMap = getImageToServiceMap();
  const recentByService = groupByServiceName(recent, imageToServiceMap);
  const summary = summarizeLiveWork(rows, now, computeOf(recent));
  let clear: number | null = 0;
  for (const [name, serviceRows] of groupByServiceName(rows, imageToServiceMap)) {
    const service = summarizeLiveWork(serviceRows, now, computeOf(recentByService.get(name)));
    if (service.backlogClearEstimateMs === null) {
      clear = null;
      break;
    }
    clear = Math.max(clear, service.backlogClearEstimateMs);
  }
  summary.backlogClearEstimateMs = clear;
  return summary;
}

/**
 * Groups rows by a key
 *
 * @param rows - the rows
 * @param keyOf - gets a row's key
 * @returns the rows for each key
 */
function groupBy<T>(rows: T[], keyOf: (row: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const key = keyOf(row);
    if (!groups.has(key)) {
      groups.set(key, []);
    }
    groups.get(key).push(row);
  }
  return groups;
}

/**
 * Builds a time series of work item counts by status and duration stats for each bucket of a range
 *
 * @param rows - the per-bucket stats rows
 * @param range - the range
 * @returns the series
 */
function buildStatusSeries(
  rows: (WorkItemMetrics & { bucket: number, status: string })[], range: StatsRange,
): object[] {
  const byBucket = groupBy(rows, (r) => String(r.bucket));
  return Array.from({ length: bucketCount(range) }, (_, i) => {
    const m = accumulateMetrics(byBucket.get(String(i)) ?? []);
    const { avgDurationMs, avgPodDurationMs } = averageDurations(m);
    return {
      t: new Date(range.start.getTime() + i * range.bucketMs).toISOString(),
      ...m.counts,
      computeMs: m.sumDuration,
      avgDurationMs,
      avgPodDurationMs,
      p95DurationMs: m.buckets ? estimatePercentile(m.buckets, m.maxDuration, 0.95) : null,
    };
  });
}

/**
 * Builds the duration histogram of a set of service level stats rows
 *
 * @param rows - the rows
 * @returns each bucket's bounds and count
 */
function buildHistogram(rows: WorkItemMetrics[]): object[] {
  const counts = DURATION_BUCKET_UPPER_BOUNDS_MS.map(() => 0).concat([0]);
  for (const row of rows) {
    row.buckets?.forEach((b, i) => { counts[i] += b; });
  }
  return counts.map((count, i) => ({
    lowerMs: i === 0 ? 0 : DURATION_BUCKET_UPPER_BOUNDS_MS[i - 1],
    upperMs: DURATION_BUCKET_UPPER_BOUNDS_MS[i] ?? null,
    count,
  }));
}

/**
 * Gets a link to the admin workflow UI jobs listing filtered to a user
 *
 * @param username - the user
 * @returns the link
 */
function workflowUiLinkForUser(username: string): string {
  const filter = JSON.stringify([{ value: `user: ${username}`, dbValue: username, field: 'user' }]);
  return `/admin/workflow-ui?tableFilter=${encodeURIComponent(filter)}`;
}

/**
 * Parses an optional name query parameter (a service, user, service chain, ...)
 *
 * @param value - the parameter value
 * @param name - the parameter name
 * @returns the value, or undefined if it wasn't given or is empty
 * @throws RequestValidationError if the value is too long
 */
function parseName(value: unknown, name: string): string | undefined {
  if (value === undefined || value === '') {
    return undefined;
  }
  const result = String(value);
  if (result.length > 255) {
    throw new RequestValidationError(`${name} must be at most 255 characters.`);
  }
  return result;
}

// What a request is scoped to by its service, user, chain, and collection query parameters
interface Scope {
  service?: string;
  user?: string;
  chain?: string;
  collection?: string;
}

/**
 * Parses the scope query parameters
 *
 * @param query - the query parameters, with lower cased keys
 * @returns the scope
 * @throws RequestValidationError if a parameter is invalid
 */
function parseScope(query: Record<string, unknown>): Scope {
  return {
    service: parseName(query.service, 'service'),
    user: parseName(query.user, 'user'),
    chain: parseName(query.chain, 'chain'),
    collection: parseName(query.collection, 'collection'),
  };
}

/**
 * Gets the IDs (images) of a service with stats in any of the given ranges or live work
 *
 * @param trx - the transaction
 * @param service - the service name
 * @param ranges - the ranges
 * @returns the service IDs
 */
async function serviceIdsFor(trx: Transaction, service: string, ranges: StatsRange[]): Promise<string[]> {
  const imageToServiceMap = getImageToServiceMap();
  const isService = (id: string): boolean => getServiceName(imageToServiceMap, id) === service;
  const ids = new Set<string>();
  for (const range of ranges) {
    for (const id of (await getServiceIdsInRange(trx, range)).filter(isService)) {
      ids.add(id);
    }
  }
  for (const row of await getLiveWork(trx, ['service_id'])) {
    if (isService(row.service_id)) {
      ids.add(row.service_id);
    }
  }
  return [...ids];
}

/**
 * Builds the stats filters for a scope, resolving its service to service IDs
 *
 * @param trx - the transaction
 * @param scope - the scope
 * @param ranges - the ranges the service's IDs are looked for in
 * @returns the filters, or null if the scope has a service with no stats or live work (so there is
 * nothing to report)
 */
async function filtersFor(trx: Transaction, scope: Scope, ranges: StatsRange[]): Promise<StatsFilters | null> {
  const filters: StatsFilters = {
    username: scope.user, serviceChain: scope.chain, collection: scope.collection,
  };
  if (scope.service !== undefined) {
    filters.serviceIDs = await serviceIdsFor(trx, scope.service, ranges);
    if (filters.serviceIDs.length === 0) {
      return null;
    }
  }
  return filters;
}

/**
 * Gets the filters for job stats, which aren't kept by service
 *
 * @param filters - the filters
 * @returns the filters without the service
 */
function jobFilters(filters: StatsFilters): StatsFilters {
  const result = { ...filters };
  delete result.serviceIDs;
  return result;
}

// The work items, live work, and recent throughput read to break work down by a dimension
interface BreakdownData {
  totals: DimensionTotals[];
  live: LiveWorkRow[];
  recent: DimensionTotals[];
}

/**
 * Reads what's needed to break work down by a dimension
 *
 * @param trx - the transaction
 * @param dimension - the dimension
 * @param range - the range
 * @param now - the current time
 * @param filters - constraints on the work
 * @returns the data
 */
async function loadBreakdown(
  trx: Transaction, dimension: Dimension, range: StatsRange, now: Date, filters: StatsFilters,
): Promise<BreakdownData> {
  const withService: Dimension[] = dimension === 'service_id' ? ['service_id'] : [dimension, 'service_id'];
  return {
    totals: await getDimensionTotals(trx, range, [dimension], filters),
    live: await getLiveWork(trx, withService as LiveWorkGroup[], filters),
    recent: await getDimensionTotals(trx, throughputRange(now), withService, filters),
  };
}

// A row of a breakdown: the work for one service, user, chain, or collection
interface BreakdownRow extends WorkItemSummary {
  name: string;
  live: LiveWorkSummary;
}

/**
 * Breaks work down by a dimension
 *
 * @param dimension - the dimension
 * @param data - the data read by loadBreakdown
 * @param range - the range
 * @param now - the current time
 * @returns the rows, the ones with the most compute time first
 */
function buildBreakdown(
  dimension: Dimension, data: BreakdownData | null, range: StatsRange, now: Date,
): BreakdownRow[] {
  if (!data) {
    return [];
  }
  const imageToServiceMap = getImageToServiceMap();
  const keyOf = <T extends { service_id?: string, username?: string, service_chain?: string, collection?: string }>(
    r: T): string => (dimension === 'service_id' ? getServiceName(imageToServiceMap, r.service_id) : (r[dimension] ?? ''));
  const totalsByKey = groupBy(data.totals, keyOf);
  const liveByKey = groupBy(data.live, keyOf);
  const recentByKey = groupBy(data.recent, keyOf);
  const keys = new Set([...totalsByKey.keys(), ...liveByKey.keys()]);
  return [...keys].map((name) => ({
    name,
    ...summarizeWorkItems(totalsByKey.get(name) ?? [], range, now),
    live: summarizeLiveAcrossServices(liveByKey.get(name) ?? [], recentByKey.get(name) ?? [], now),
  })).sort((a, b) => b.computeMs - a.computeMs || b.processed - a.processed
    || (b.live.ready + b.live.running) - (a.live.ready + a.live.running) || a.name.localeCompare(b.name))
    .slice(0, MAX_DETAIL_ROWS);
}

// A row of the services table
interface ServiceRow extends WorkItemSummary {
  name: string;
  previousSuccessRate: number | null;
  previousTotal: number;
  previousProcessed: number;
  live: LiveWorkSummary;
  spark: number[];
  sparkFailed: number[];
  isIdle: boolean;
}

/**
 * Builds a row for each service with work in a range or live work, optionally only the work of a
 * user, service chain, and/or collection
 *
 * @param trx - the transaction
 * @param range - the range
 * @param previous - the previous range, for comparison
 * @param now - the current time
 * @param filters - constraints on the work
 * @returns the rows, the ones with the most live work first, and the rows read (so callers that also
 * need them for totals don't query them again)
 */
async function loadServiceRows(
  trx: Transaction, range: StatsRange, previous: StatsRange, now: Date, filters: StatsFilters,
): Promise<{
    services: ServiceRow[], totals: ServiceStatusTotals[], previousTotals: ServiceStatusTotals[],
    live: LiveWorkRow[], recent: ServiceStatusTotals[], sparkBucketMs: number
  }> {
  const sparkRange = withMaxBuckets(range, MAX_SPARKLINE_BUCKETS);
  const filtered = hasDimensionFilters(filters);
  const totals = await getServiceTotals(trx, range, filters);
  const previousTotals = await getServiceTotals(trx, previous, filters);
  const sparks = await getServiceSeries(trx, sparkRange, filters);
  const live = await getLiveWork(trx, ['service_id'], filters);
  const recent = await getServiceTotals(trx, throughputRange(now), filters);

  const imageToServiceMap = getImageToServiceMap();
  const totalsByService = groupByServiceName(totals, imageToServiceMap);
  const previousByService = groupByServiceName(previousTotals, imageToServiceMap);
  const sparksByService = groupByServiceName(sparks, imageToServiceMap);
  const liveByService = groupByServiceName(live, imageToServiceMap);
  const recentByService = groupByServiceName(recent, imageToServiceMap);
  const sparkBuckets = bucketCount(sparkRange);

  // unfiltered, every deployed service is listed, even if idle
  const names = new Set<string>([
    ...(filtered ? [] : Object.values(imageToServiceMap)), ...totalsByService.keys(), ...liveByService.keys(),
  ]);
  const services = [...names].map((name) => {
    const summary = summarizeWorkItems(totalsByService.get(name) ?? [], range, now);
    const previousSummary = summarizeWorkItems(previousByService.get(name) ?? [], previous, now);
    const serviceLive = summarizeLiveWork(liveByService.get(name) ?? [], now, computeOf(recentByService.get(name)));
    const spark = Array.from({ length: sparkBuckets }, () => 0);
    const sparkFailed = Array.from({ length: sparkBuckets }, () => 0);
    for (const row of sparksByService.get(name) ?? []) {
      // canceled work items aren't part of the trend - a mass cancellation would flatten the rest
      if (row.status !== 'canceled') {
        spark[row.bucket] += row.count;
      }
      if (row.status === 'failed') {
        sparkFailed[row.bucket] += row.count;
      }
    }
    return {
      name,
      ...summary,
      previousSuccessRate: previousSummary.successRate,
      previousTotal: previousSummary.total,
      previousProcessed: previousSummary.processed,
      live: serviceLive,
      spark,
      sparkFailed,
      isIdle: summary.total === 0 && serviceLive.ready === 0 && serviceLive.running === 0,
    };
  }).sort((a, b) => (b.live.ready + b.live.running) - (a.live.ready + a.live.running)
    || b.processed - a.processed || a.name.localeCompare(b.name));
  return { services, totals, previousTotals, live, recent, sparkBucketMs: sparkRange.bucketMs };
}

/**
 * Gets the dashboard's overall summary: system wide work item totals with period over period
 * comparison, a time series, the duration histogram, each service's stats and live work, finished
 * job stats, system queue sizes, and how fresh the stats are.
 *
 * @param query - the query parameters, with lower cased keys
 * @returns the summary
 */
async function buildSummary(query: Record<string, unknown>): Promise<object> {
  const now = new Date();
  const range = parseRange(query, now);
  const previous = previousRange(range, now, env.workItemsStatsMinuteRetentionDays);

  const [data, queues] = await Promise.all([
    readOnly(async (trx) => ({
      services: await loadServiceRows(trx, range, previous, now, {}),
      series: await getStatusSeries(trx, range),
      jobs: await getJobTotals(trx, range, false),
      previousJobs: await getJobTotals(trx, previous, false),
      lastUpdated: await getStatsLastUpdated(trx),
    })),
    getSystemQueueMetrics() as Promise<DashboardQueues>,
  ]);

  const { lastUpdated } = data;
  return {
    generatedAt: now.toISOString(),
    statsLastUpdated: lastUpdated?.toISOString() ?? null,
    statsAgeMs: lastUpdated ? Math.max(0, now.getTime() - lastUpdated.getTime()) : null,
    range: rangeJson(range),
    previousRange: rangeJson(previous),
    sparkBucketMs: data.services.sparkBucketMs,
    totals: summarizeWorkItems(data.services.totals, range, now),
    previousTotals: summarizeWorkItems(data.services.previousTotals, previous, now),
    live: summarizeLiveAcrossServices(data.services.live, data.services.recent, now),
    // the duration assumed for backlog work items with no duration to estimate from
    defaultBacklogEstimateMs: DEFAULT_EXPECTED_DURATION_MS,
    // the window the recent throughput (to estimate how long backlogs take to clear) is measured over
    throughputWindowMs: THROUGHPUT_WINDOW_MS,
    series: buildStatusSeries(data.series, range),
    histogram: buildHistogram(data.services.totals),
    services: data.services.services,
    jobs: summarizeJobs(data.jobs),
    previousJobs: summarizeJobs(data.previousJobs),
    queues,
  };
}

/**
 * Gets every service's stats and live work, optionally only the work of a user, service chain,
 * and/or collection. Unfiltered, the duration percentiles are available (from the service level
 * stats); filtered they are null, as the user level stats have no duration histograms.
 *
 * @param query - the query parameters, with lower cased keys: user, chain, collection, and the
 * range parameters
 * @returns the services
 */
async function buildServices(query: Record<string, unknown>): Promise<object> {
  const now = new Date();
  const range = parseRange(query, now);
  const previous = previousRange(range, now, env.workItemsStatsMinuteRetentionDays);
  const scope = parseScope(query);
  const filters = { username: scope.user, serviceChain: scope.chain, collection: scope.collection };
  const data = await readOnly((trx) => loadServiceRows(trx, range, previous, now, filters));
  return {
    generatedAt: now.toISOString(),
    range: rangeJson(range),
    previousRange: rangeJson(previous),
    sparkBucketMs: data.sparkBucketMs,
    user: scope.user ?? null,
    chain: scope.chain ?? null,
    collection: scope.collection ?? null,
    services: data.services,
  };
}

/**
 * Gets the details of a service: its work item totals with period over period comparison, a time
 * series, its duration histogram, its stats by image (version), its failure message categories,
 * the users and service chains with the most work for it, and its live work. With a user, service
 * chain, or collection, only that work is included - and the histogram and failure categories,
 * which aren't kept by those, are not available.
 *
 * @param serviceName - the service name
 * @param query - the query parameters, with lower cased keys
 * @returns the details
 */
async function buildServiceDetails(serviceName: string, query: Record<string, unknown>): Promise<object> {
  const now = new Date();
  const range = parseRange(query, now);
  const previous = previousRange(range, now, env.workItemsStatsMinuteRetentionDays);
  const scope = { ...parseScope(query), service: serviceName };
  const filtered = scope.user !== undefined || scope.chain !== undefined || scope.collection !== undefined;

  const data = await readOnly(async (trx) => {
    const filters = await filtersFor(trx, scope, [range, previous]);
    if (!filters) {
      return null;
    }
    return {
      totals: await getServiceTotals(trx, range, filters),
      previousTotals: await getServiceTotals(trx, previous, filters),
      series: await getStatusSeries(trx, range, filters),
      failures: filtered ? [] : await getFailureCategories(trx, range, filters),
      users: await loadBreakdown(trx, 'username', range, now, filters),
      chains: await loadBreakdown(trx, 'service_chain', range, now, filters),
    };
  });

  // the images are sanitized (as in the workflow UI) so they don't expose the ECR account
  const images = [...groupBy(data?.totals ?? [], (r) => sanitizeImage(r.service_id)).entries()].map(([image, rows]) => ({
    image, ...summarizeWorkItems(rows, range, now),
  })).sort((a, b) => b.total - a.total);

  const failureCategories = filtered ? null : [...groupBy(data?.failures ?? [], (r) => `${r.status}\n${r.message_category}`).values()]
    .map((rows) => ({
      status: rows[0].status,
      messageCategory: rows[0].message_category || null,
      count: rows.reduce((sum, r) => sum + r.count, 0),
    }))
    .sort((a, b) => b.count - a.count)
    .slice(0, MAX_FAILURE_CATEGORIES);

  const users = buildBreakdown('username', data?.users, range, now).map(({ name, ...rest }) => ({ username: name, ...rest }));
  // a service's live work is all the one service's, so its users' live work adds up to its own
  const liveRows = data?.users.live ?? [];
  const recentRows = data?.users.recent ?? [];

  return {
    service: serviceName,
    user: scope.user ?? null,
    chain: scope.chain ?? null,
    collection: scope.collection ?? null,
    generatedAt: now.toISOString(),
    range: rangeJson(range),
    previousRange: rangeJson(previous),
    totals: summarizeWorkItems(data?.totals ?? [], range, now),
    previousTotals: summarizeWorkItems(data?.previousTotals ?? [], previous, now),
    live: summarizeLiveWork(liveRows, now, computeOf(recentRows)),
    series: buildStatusSeries(data?.series ?? [], range),
    histogram: filtered ? null : buildHistogram(data?.totals ?? []),
    images,
    failureCategories,
    users,
    chains: buildBreakdown('service_chain', data?.chains, range, now),
  };
}

// A row of the users or service chains table
interface DimensionRow extends WorkItemSummary {
  name: string;
  // null when the table is filtered to a service, as finished job stats aren't kept by service
  jobs: JobSummary | null;
  live: LiveWorkSummary;
  // whether there was no work in the range and none is queued or running
  isIdle: boolean;
}

// The columns the users and service chains tables can be sorted by (the dashboard's column keys),
// each getting the value to sort by. Missing values (e.g. no success rate) sort as -1, i.e. last
// when descending.
const DIMENSION_SORTS: Record<string, (u: DimensionRow) => number | string> = {
  name: (u) => u.name,
  // the users table's name column
  username: (u) => u.name,
  computeMs: (u) => u.computeMs,
  total: (u) => u.processed,
  failed: (u) => u.counts.failed,
  successRate: (u) => u.successRate ?? -1,
  retries: (u) => u.retries,
  avg: (u) => u.avgDurationMs ?? -1,
  avgPod: (u) => u.avgPodDurationMs ?? -1,
  jobs: (u) => u.jobs?.total ?? -1,
  sync: (u) => u.jobs?.sync.avgDurationMs ?? -1,
  async: (u) => u.jobs?.async.avgDurationMs ?? -1,
  ready: (u) => u.live.ready,
  backlogCompute: (u) => u.live.backlogComputeEstimateMs,
  // a backlog that can't be estimated (no recent throughput) sorts as the longest
  backlogClear: (u) => u.live.backlogClearEstimateMs ?? Number.MAX_SAFE_INTEGER,
  running: (u) => u.live.running,
};
const DEFAULT_DIMENSION_SORT = 'computeMs';

/**
 * Parses the sort query parameters of the users or service chains table
 *
 * @param sort - the sort parameter: a key of DIMENSION_SORTS (default computeMs)
 * @param dir - the dir parameter: asc or desc (default desc)
 * @returns the sort
 * @throws RequestValidationError if either parameter is invalid
 */
function parseDimensionSort(sort: unknown, dir: unknown): { key: string, dir: 'asc' | 'desc' } {
  const key = sort === undefined ? DEFAULT_DIMENSION_SORT : String(sort);
  if (!Object.prototype.hasOwnProperty.call(DIMENSION_SORTS, key)) {
    throw new RequestValidationError(`sort must be one of ${Object.keys(DIMENSION_SORTS).join(', ')}.`);
  }
  const direction = dir === undefined ? 'desc' : String(dir).toLowerCase();
  if (direction !== 'asc' && direction !== 'desc') {
    throw new RequestValidationError('dir must be asc or desc.');
  }
  return { key, dir: direction };
}

/**
 * Compares users or service chains table rows for a sort. Ties are broken by compute time, then
 * work items, then live work (all descending), then name.
 *
 * @param sort - the sort
 * @returns the comparator
 */
function compareDimensionRows(sort: { key: string, dir: 'asc' | 'desc' }): (a: DimensionRow, b: DimensionRow) => number {
  const valueOf = DIMENSION_SORTS[sort.key];
  const sign = sort.dir === 'asc' ? 1 : -1;
  return (a, b): number => {
    const x = valueOf(a);
    const y = valueOf(b);
    const primary = typeof x === 'string' ? x.localeCompare(y as string) : x - (y as number);
    return sign * primary || b.computeMs - a.computeMs || b.processed - a.processed
      || (b.live.ready + b.live.running) - (a.live.ready + a.live.running) || a.name.localeCompare(b.name);
  };
}

/**
 * Gets the users or service chains with work in a range, sorted (by default by compute time - the
 * summed duration of their work items - descending), with their finished job stats and live work.
 * Every row is ranked and only the first limit are returned, so the sort picks which are returned.
 *
 * Optional query parameters narrow the rows: filter to those whose name contains it (ignoring
 * case), and service, user, chain, and collection to the work of that service, user, service
 * chain, and/or collection. With a service the job stats aren't available, as finished job stats
 * aren't kept by service.
 *
 * The service chains also include every service chain configured in services.yml (when not
 * narrowed to a service, user, or collection), even those with no work. With hideidle=true the
 * idle rows - no work in the range and none queued or running - are left out before the rows are
 * limited, and counted in idleHidden.
 *
 * @param dimension - username for the users, service_chain for the service chains
 * @param query - the query parameters, with lower cased keys
 * @returns the rows, the number of rows before the limit, the number of idle rows left out, and
 * the sort and scope used
 */
async function buildDimensionList(
  dimension: 'username' | 'service_chain', query: Record<string, unknown>,
): Promise<{
    range: StatsRange, now: Date, rows: DimensionRow[], total: number, idleHidden: number, sort: object, scope: Scope
  }> {
  const now = new Date();
  const range = parseRange(query, now);
  const limit = parseLimit(query.limit, DEFAULT_USER_LIMIT, MAX_USER_LIMIT);
  const filter = parseName(query.filter, 'filter')?.toLowerCase();
  const scope = parseScope(query);
  const sort = parseDimensionSort(query.sort, query.dir);
  const hideIdle = String(query.hideidle ?? 'false').toLowerCase() === 'true';
  const unscoped = scope.service === undefined && scope.user === undefined && scope.collection === undefined;

  const data = await readOnly(async (trx) => {
    const filters = await filtersFor(trx, scope, [range]);
    if (!filters) {
      return null;
    }
    return {
      breakdown: await loadBreakdown(trx, dimension, range, now, filters),
      jobs: scope.service === undefined ? await getJobTotals(trx, range, [dimension], jobFilters(filters)) : null,
    };
  });

  const keyOf = <T extends { username?: string, service_chain?: string }>(r: T): string => r[dimension] ?? '';
  const totalsByKey = groupBy(data?.breakdown.totals ?? [], keyOf);
  const liveByKey = groupBy(data?.breakdown.live ?? [], keyOf);
  const recentByKey = groupBy(data?.breakdown.recent ?? [], keyOf);
  const jobsByKey = groupBy(data?.jobs ?? [], keyOf);
  const names = new Set([
    ...(dimension === 'service_chain' && unscoped ? getServiceNames() : []),
    ...totalsByKey.keys(), ...liveByKey.keys(), ...jobsByKey.keys(),
  ]);
  const matching: DimensionRow[] = [...names]
    .filter((name) => !filter || name.toLowerCase().includes(filter))
    .map((name) => {
      const summary = summarizeWorkItems(totalsByKey.get(name) ?? [], range, now);
      const jobs = data?.jobs ? summarizeJobs(jobsByKey.get(name) ?? []) : null;
      const live = summarizeLiveAcrossServices(liveByKey.get(name) ?? [], recentByKey.get(name) ?? [], now);
      return {
        name, ...summary, jobs, live,
        isIdle: summary.total === 0 && live.ready === 0 && live.running === 0 && (jobs?.total ?? 0) === 0,
      };
    });
  const rows = (hideIdle ? matching.filter((r) => !r.isIdle) : matching).sort(compareDimensionRows(sort));
  return {
    range, now, rows: rows.slice(0, limit), total: rows.length, idleHidden: matching.length - rows.length, sort, scope,
  };
}

/**
 * Gets the users with work in a range - see buildDimensionList
 *
 * @param query - the query parameters, with lower cased keys
 * @returns the users
 */
async function buildUsers(query: Record<string, unknown>): Promise<object> {
  const { range, now, rows, total, sort, scope } = await buildDimensionList('username', query);
  return {
    generatedAt: now.toISOString(),
    range: rangeJson(range),
    service: scope.service ?? null,
    chain: scope.chain ?? null,
    collection: scope.collection ?? null,
    sort,
    totalUsers: total,
    users: rows.map(({ name, ...rest }) => ({ username: name, ...rest })),
  };
}

/**
 * Gets the service chains configured or with work in a range - see buildDimensionList
 *
 * @param query - the query parameters, with lower cased keys
 * @returns the service chains
 */
async function buildChains(query: Record<string, unknown>): Promise<object> {
  const { range, now, rows, total, idleHidden, sort, scope } = await buildDimensionList('service_chain', query);
  return {
    generatedAt: now.toISOString(),
    range: rangeJson(range),
    service: scope.service ?? null,
    user: scope.user ?? null,
    collection: scope.collection ?? null,
    sort,
    totalChains: total,
    idleHidden,
    chains: rows,
  };
}

/**
 * Gets the details of a user: their work item stats by service and service chain, a time series,
 * their finished job stats, and their live work. With a service chain or collection, only that
 * work is included.
 *
 * @param username - the user
 * @param query - the query parameters, with lower cased keys
 * @returns the details
 */
async function buildUserDetails(username: string, query: Record<string, unknown>): Promise<object> {
  const now = new Date();
  const range = parseRange(query, now);
  const scope = parseScope(query);
  const filters: StatsFilters = { username, serviceChain: scope.chain, collection: scope.collection };

  const data = await readOnly(async (trx) => ({
    services: await loadBreakdown(trx, 'service_id', range, now, filters),
    chains: await loadBreakdown(trx, 'service_chain', range, now, filters),
    series: await getStatusSeries(trx, range, filters),
    jobs: await getJobTotals(trx, range, true, filters),
  }));

  return {
    username,
    chain: scope.chain ?? null,
    collection: scope.collection ?? null,
    generatedAt: now.toISOString(),
    range: rangeJson(range),
    totals: summarizeWorkItems(data.services.totals, range, now),
    series: buildStatusSeries(data.series, range),
    services: buildBreakdown('service_id', data.services, range, now),
    chains: buildBreakdown('service_chain', data.chains, range, now),
    jobs: summarizeJobs(data.jobs),
    live: summarizeLiveAcrossServices(data.services.live, data.services.recent, now),
    jobsLink: workflowUiLinkForUser(username),
  };
}

/**
 * Gets the details of a service chain: its work item stats by service (its steps), user, and
 * collection, a time series, its finished job stats, and its live work. With a user or collection,
 * only that work is included.
 *
 * @param chain - the service chain (a service name from services.yml), or '' for the work
 * aggregated before service chains were recorded
 * @param query - the query parameters, with lower cased keys
 * @returns the details
 */
async function buildChainDetails(chain: string, query: Record<string, unknown>): Promise<object> {
  const now = new Date();
  const range = parseRange(query, now);
  const scope = parseScope(query);
  const filters: StatsFilters = { serviceChain: chain, username: scope.user, collection: scope.collection };

  const data = await readOnly(async (trx) => ({
    services: await loadBreakdown(trx, 'service_id', range, now, filters),
    users: await loadBreakdown(trx, 'username', range, now, filters),
    collections: await loadBreakdown(trx, 'collection', range, now, filters),
    series: await getStatusSeries(trx, range, filters),
    jobs: await getJobTotals(trx, range, false, filters),
  }));

  return {
    chain,
    user: scope.user ?? null,
    collection: scope.collection ?? null,
    generatedAt: now.toISOString(),
    range: rangeJson(range),
    totals: summarizeWorkItems(data.services.totals, range, now),
    series: buildStatusSeries(data.series, range),
    services: buildBreakdown('service_id', data.services, range, now),
    users: buildBreakdown('username', data.users, range, now),
    collections: buildBreakdown('collection', data.collections, range, now),
    jobs: summarizeJobs(data.jobs),
    live: summarizeLiveAcrossServices(data.services.live, data.services.recent, now),
  };
}

/**
 * Gets the collections with the most work items in a range, for the dashboard's collection filter.
 * The work of a job with several collections counts for each of them.
 *
 * @param query - the query parameters, with lower cased keys
 * @returns the collections
 */
async function buildCollections(query: Record<string, unknown>): Promise<object> {
  const now = new Date();
  const range = parseRange(query, now);
  const keys = await readOnly((trx) => getTopCollections(trx, range, MAX_COLLECTIONS));
  const counts = new Map<string, number>();
  for (const { collection, count } of keys) {
    for (const id of collection.split(',')) {
      counts.set(id, (counts.get(id) ?? 0) + count);
    }
  }
  return {
    generatedAt: now.toISOString(),
    range: rangeJson(range),
    collections: [...counts.entries()]
      .map(([collection, workItems]) => ({ collection, workItems }))
      .sort((a, b) => b.workItems - a.workItems || a.collection.localeCompare(b.collection))
      .slice(0, MAX_COLLECTIONS),
  };
}

// The downloads from a site for a range
interface DownloadSiteSummary {
  // the work items that downloaded from the site, by status
  counts: StatusCounts;
  workItems: number;
  successRate: number | null;
  downloads: number;
  downloadsPerMinute: number;
  bytes: number;
  avgDownloadMs: number | null;
  maxDownloadMs: number | null;
  // the average transfer rate of a download
  bytesPerSecond: number | null;
  // the summed time of the downloads
  downloadMs: number;
}

/**
 * Summarizes download stats rows
 *
 * @param rows - the rows
 * @param range - the range they are for
 * @param now - the current time
 * @returns the summary
 */
function summarizeDownloads(rows: DownloadTotals[], range: StatsRange, now: Date): DownloadSiteSummary {
  const counts = emptyCounts();
  let workItems = 0;
  let downloads = 0;
  let bytes = 0;
  let sumMs = 0;
  let maxMs = 0;
  for (const row of rows) {
    if (row.status && (STATUSES as readonly string[]).includes(row.status)) {
      counts[row.status as Status] += row.work_item_count;
    }
    workItems += row.work_item_count;
    downloads += row.download_count;
    bytes += row.sum_bytes;
    sumMs += row.sum_download_ms;
    maxMs = Math.max(maxMs, row.max_download_ms);
  }
  return {
    counts,
    workItems,
    successRate: successRate(counts),
    downloads,
    downloadsPerMinute: downloads / (elapsedMs(range, now) / 60_000),
    bytes,
    avgDownloadMs: downloads > 0 ? Math.round(sumMs / downloads) : null,
    maxDownloadMs: downloads > 0 ? maxMs : null,
    bytesPerSecond: sumMs > 0 ? bytes / (sumMs / 1000) : null,
    downloadMs: sumMs,
  };
}

/**
 * Gets the download sites (hosts) the services downloaded from in a range, with their download
 * stats and the services that used them, optionally only for a service. The downloads are those
 * harmony-service-lib logged (HTTP downloads), as reported by the service runner.
 *
 * @param query - the query parameters, with lower cased keys: service and the range parameters
 * @returns the download sites
 */
async function buildDownloadSites(query: Record<string, unknown>): Promise<object> {
  const now = new Date();
  const range = parseRange(query, now);
  const { service } = parseScope(query);
  const rows = await readOnly(async (trx) => {
    const filters = await filtersFor(trx, { service }, [range]);
    return filters ? getDownloadTotals(trx, range, ['host', 'service_id', 'status'], { filters }) : [];
  });
  const imageToServiceMap = getImageToServiceMap();
  const sites = [...groupBy(rows, (r) => r.host).entries()].map(([host, hostRows]) => ({
    host,
    ...summarizeDownloads(hostRows, range, now),
    services: [...new Set(hostRows.map((r) => getServiceName(imageToServiceMap, r.service_id)))].sort(),
  })).sort((a, b) => b.downloads - a.downloads || a.host.localeCompare(b.host)).slice(0, MAX_DOWNLOAD_SITES);
  return {
    generatedAt: now.toISOString(),
    range: rangeJson(range),
    service: service ?? null,
    sites,
  };
}

/**
 * Gets the details of a download site: its download stats, a time series, and its stats by service
 *
 * @param host - the host
 * @param query - the query parameters, with lower cased keys
 * @returns the details
 */
async function buildDownloadSiteDetails(host: string, query: Record<string, unknown>): Promise<object> {
  const now = new Date();
  const range = parseRange(query, now);
  const filters = { host };
  const data = await readOnly(async (trx) => ({
    byService: await getDownloadTotals(trx, range, ['service_id', 'status'], { filters }),
    series: await getDownloadTotals(trx, range, [], { byBucket: true, filters }),
  }));
  const imageToServiceMap = getImageToServiceMap();
  const byBucket = groupBy(data.series, (r) => String(r.bucket));
  return {
    host,
    generatedAt: now.toISOString(),
    range: rangeJson(range),
    totals: summarizeDownloads(data.byService, range, now),
    series: Array.from({ length: bucketCount(range) }, (_, i) => {
      const rows = byBucket.get(String(i)) ?? [];
      const downloads = rows.reduce((sum, r) => sum + r.download_count, 0);
      const sumMs = rows.reduce((sum, r) => sum + r.sum_download_ms, 0);
      return {
        t: new Date(range.start.getTime() + i * range.bucketMs).toISOString(),
        downloads,
        bytes: rows.reduce((sum, r) => sum + r.sum_bytes, 0),
        avgDownloadMs: downloads > 0 ? Math.round(sumMs / downloads) : null,
      };
    }),
    services: [...groupByServiceName(data.byService, imageToServiceMap).entries()].map(([name, rows]) => ({
      name, ...summarizeDownloads(rows, range, now),
    })).sort((a, b) => b.downloads - a.downloads),
  };
}

/**
 * Gets the oldest jobs that are still running, and how many running jobs there are and appear
 * stalled
 *
 * @param query - the query parameters, with lower cased keys
 * @returns the running jobs
 */
async function buildRunningJobs(query: Record<string, unknown>): Promise<object> {
  const now = new Date();
  const limit = parseLimit(query.limit, DEFAULT_RUNNING_JOBS_LIMIT, MAX_RUNNING_JOBS_LIMIT);
  const { jobs, runningCount, stalledCount } = await readOnly(
    (trx) => getLongestRunningJobs(trx, limit, STALLED_JOB_MS, now));
  return {
    generatedAt: now.toISOString(),
    runningCount,
    stalledCount,
    stalledAfterMs: STALLED_JOB_MS,
    jobs: jobs.map((j) => ({
      jobID: j.jobID,
      username: j.username,
      status: j.status,
      progress: j.progress,
      numInputGranules: j.numInputGranules,
      serviceName: j.service_name ?? null,
      isAsync: j.isAsync,
      createdAt: j.createdAt.toISOString(),
      updatedAt: j.updatedAt.toISOString(),
      ageMs: now.getTime() - j.createdAt.getTime(),
      sinceUpdateMs: now.getTime() - j.updatedAt.getTime(),
      link: `/admin/workflow-ui/${j.jobID}`,
    })),
  };
}

/**
 * Gets a link to the admin workflow UI page of a job, with its work items filtered to a status
 *
 * @param jobID - the job
 * @param status - the work item status
 * @returns the link
 */
function workflowUiLinkForJobWorkItems(jobID: string, status: string): string {
  const filter = JSON.stringify([{ value: `status: ${status}`, dbValue: status, field: 'status' }]);
  return `/admin/workflow-ui/${jobID}?tableFilter=${encodeURIComponent(filter)}`;
}

/**
 * Gets the jobs with the most work items that reached a status in a range, optionally only for a
 * service, user, service chain, and/or collection - what the dashboard shows when a work item
 * status count is selected.
 *
 * @param query - the query parameters, with lower cased keys: status (required), service, user,
 * chain, collection, limit, and the range parameters
 * @returns the jobs
 */
async function buildJobsWithWorkItemStatus(query: Record<string, unknown>): Promise<object> {
  const now = new Date();
  const range = parseRange(query, now);
  const limit = parseLimit(query.limit, DEFAULT_STATUS_JOBS_LIMIT, MAX_STATUS_JOBS_LIMIT);
  const status = String(query.status ?? '');
  if (!(STATUSES as readonly string[]).includes(status)) {
    throw new RequestValidationError(`status must be one of ${STATUSES.join(', ')}.`);
  }
  const scope = parseScope(query);

  const jobs = await readOnly(async (trx) => {
    let serviceIDs: string[] | undefined;
    if (scope.service !== undefined) {
      const imageToServiceMap = getImageToServiceMap();
      serviceIDs = (await getServiceIdsInRange(trx, range))
        .filter((id) => getServiceName(imageToServiceMap, id) === scope.service);
      if (serviceIDs.length === 0) {
        return [];
      }
    }
    // one more than the limit, to tell whether there are more
    return getJobsWithWorkItemStatus(trx, range, status, limit + 1, {
      serviceIDs, username: scope.user, serviceChain: scope.chain, collection: scope.collection,
    });
  });

  // The work reaper deletes the work items of finished jobs after REAPABLE_WORK_AGE_MINUTES, so a
  // range starting before then may be missing jobs
  const reapedBefore = new Date(now.getTime() - env.reapableWorkAgeMinutes * MS_PER_MINUTE);

  return {
    generatedAt: now.toISOString(),
    range: rangeJson(range),
    workItemsReapedBefore: range.start < reapedBefore ? reapedBefore.toISOString() : null,
    status,
    service: scope.service ?? null,
    user: scope.user ?? null,
    chain: scope.chain ?? null,
    collection: scope.collection ?? null,
    hasMore: jobs.length > limit,
    jobs: jobs.slice(0, limit).map((j) => ({
      jobID: j.jobID,
      username: j.username,
      jobStatus: j.status,
      workItemCount: j.count,
      lastUpdated: j.lastUpdated.toISOString(),
      link: workflowUiLinkForJobWorkItems(j.jobID, status),
    })),
  };
}

/**
 * Gets the pods of every service, from the Kubernetes API
 *
 * @returns the pods
 */
async function buildPods(): Promise<object> {
  const now = new Date();
  return { generatedAt: now.toISOString(), ...await getDashboardPods() };
}

/**
 * Creates an express handler that responds with a (cached) dashboard API response, in the
 * requested version of its format (with the version in the response)
 *
 * @param name - the name of the endpoint, used in the cache key
 * @param build - builds the response from the request's path parameter (if any) and query
 * @param options - allowEmptyName: whether the path parameter may be empty (e.g. the service
 * chain of work aggregated before chains were recorded)
 * @returns the handler
 */
function dashboardApiHandler(
  name: string,
  build: (param: string | undefined, query: Record<string, unknown>) => Promise<object>,
  options: { allowEmptyName?: boolean } = {},
): (req: HarmonyRequest, res: Response, next: NextFunction) => Promise<void> {
  return async (req, res, next): Promise<void> => {
    try {
      const query = keysToLowerCase(req.query) as Record<string, unknown>;
      const version = parseVersion(query.version);
      delete query.version;
      const param = req.params?.name;
      if (param !== undefined && ((param.length === 0 && !options.allowEmptyName) || param.length > 255)) {
        throw new RequestValidationError('Invalid name.');
      }
      const key = cacheKey(param === undefined ? name : `${name}/${param}`, { ...query, version });
      const body = await cached(key, () => build(param, query));
      res.json({ ...body, version });
    } catch (e) {
      next(e);
    }
  };
}

export const getDashboardSummary = dashboardApiHandler('summary', (_, query) => buildSummary(query));
export const getDashboardServices = dashboardApiHandler('services', (_, query) => buildServices(query));
export const getDashboardServiceDetails = dashboardApiHandler(
  'services', (name, query) => buildServiceDetails(name, query));
export const getDashboardUsers = dashboardApiHandler('users', (_, query) => buildUsers(query));
export const getDashboardUserDetails = dashboardApiHandler(
  'users', (name, query) => buildUserDetails(name, query));
export const getDashboardChains = dashboardApiHandler('chains', (_, query) => buildChains(query));
export const getDashboardChainDetails = dashboardApiHandler(
  'chains', (name, query) => buildChainDetails(name, query), { allowEmptyName: true });
export const getDashboardCollections = dashboardApiHandler('collections', (_, query) => buildCollections(query));
export const getDashboardDownloadSites = dashboardApiHandler(
  'download-sites', (_, query) => buildDownloadSites(query));
export const getDashboardDownloadSiteDetails = dashboardApiHandler(
  'download-sites', (name, query) => buildDownloadSiteDetails(name, query));
export const getDashboardPodsHandler = dashboardApiHandler('pods', () => buildPods());
export const getDashboardRunningJobs = dashboardApiHandler('running-jobs', (_, query) => buildRunningJobs(query));
export const getDashboardJobsByWorkItemStatus = dashboardApiHandler(
  'work-item-status-jobs', (_, query) => buildJobsWithWorkItemStatus(query));

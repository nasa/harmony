import _ from 'lodash';

import { DownloadSummary, WorkItemStatus } from './work-item-interface';

/**
 *
 * Interface for work item updates
 *
 */
export default interface WorkItemUpdate {

  // the database ID of the related WorkItem
  workItemID: number;

  // The status of the operation - see WorkItemStatus
  status?: WorkItemStatus;

  // The ID of the scroll session (only used for the query cmr service)
  scrollID?: string;

  // The workflowStepIndex of the work item
  workflowStepIndex?: number;

  // The number of cmr hits (only used for the query cmr service)
  hits?: number;

  // The location of the resulting STAC catalog(s)
  results?: string[];

  // The sum of the sizes (in mb) of the items associated with this work item
  totalItemsSize?: number;

  // The size (in bytes) of each data item produced by this work item (used for batching)
  outputItemSizes?: number[];

  // message from service processing
  message?: string;

  // The category of the message from the service
  message_category?: string;

  // how long the work item took to process
  duration?: number;

  // the downloads the service made for the work item, by host (as logged by the service)
  downloads?: DownloadSummary[];
}

// The most hosts kept for a work item, and the longest host name kept
const MAX_DOWNLOAD_HOSTS = 20;
const MAX_HOST_LENGTH = 255;

/**
 * Validates the download summaries of a work item update, which come from the service pod. Entries
 * that aren't valid summaries are dropped, and at most MAX_DOWNLOAD_HOSTS (the ones with the most
 * downloads) are kept.
 *
 * @param value - the downloads from the update
 * @returns the valid summaries, or undefined if there are none
 */
export function sanitizeDownloads(value: unknown): DownloadSummary[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const isCount = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;
  const summaries = value
    .filter((d) => d && typeof d.host === 'string' && d.host.length > 0
      && isCount(d.count) && isCount(d.bytes) && isCount(d.sumMs) && isCount(d.maxMs))
    .map((d) => ({
      host: d.host.slice(0, MAX_HOST_LENGTH),
      count: Math.round(d.count),
      bytes: d.bytes,
      sumMs: Math.round(d.sumMs),
      maxMs: Math.round(d.maxMs),
    }))
    .sort((a, b) => b.count - a.count)
    .slice(0, MAX_DOWNLOAD_HOSTS);
  return summaries.length > 0 ? summaries : undefined;
}

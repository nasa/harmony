// functions used for creating batches of inputs to aggregation steps

import axios, { AxiosResponse } from 'axios';
import { v4 as uuid } from 'uuid';
import { Logger } from 'winston';

import { createDecrypter, createEncrypter } from './crypto';
import env from './env';
import { objectStoreForProtocol } from './object-store';
import { getCatalogItemUrls, getItemDataFileLinks, readCatalogItems } from './stac';
import { makeWorkScheduleRequest } from '../backends/workflow-orchestration/work-item-polling';
import { Batch, withHighestBatchIDForJobService } from '../models/batch';
import BatchItem, {
  getByJobServiceBatch, getCurrentBatchSizeAndCount, getItemUrlsForJobServiceBatch,
  getMaxSortIndexForJobServiceBatch,
} from '../models/batch-item';
import DataOperation from '../models/data-operation';
import { incrementReadyCount } from '../models/user-work';
import WorkItem from '../models/work-item';
import { WorkItemStatus } from '../models/work-item-interface';
import WorkItemUpdate from '../models/work-item-update';
import WorkflowStep from '../models/workflow-steps';
import { Transaction } from '../util/db';

/**
 * Whether the error is from an HTTP request that timed out
 *
 * @param e - the error
 * @returns true if the error is an axios timeout error
 */
function isTimeoutError(e: unknown): boolean {
  return axios.isAxiosError(e) && (e.code === 'ECONNABORTED' || e.code === 'ETIMEDOUT');
}

/**
 * Make a HEAD request for the given url, retrying up to `objectSizeRequestTimeoutRetries`
 * times if the request times out. Any other error is thrown immediately.
 *
 * @param url - the url of the object
 * @param headers - the headers to send with the request
 * @param logger - a Logger instance
 * @returns the HEAD response
 */
async function headWithTimeoutRetries(
  url: string, headers: Record<string, string>, logger: Logger,
): Promise<AxiosResponse> {
  const retries = env.objectSizeRequestTimeoutRetries;
  const config = { headers, timeout: env.objectSizeRequestTimeoutMs };
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    try {
      return await axios.head(url, config);
    } catch (e) {
      if (!isTimeoutError(e)) {
        throw e;
      }
      logger.warn(`HEAD request for ${url} timed out, retrying (retry ${attempt} of ${retries})`);
    }
  }
  return axios.head(url, config);
}

/**
 * Get the size in bytes of the object at the given url. Returns 0 if the size cannot be
 * determined, including when an HTTP request still times out after its retries.
 *
 * @param url - the url of the object
 * @param token - the access token for the user's request
 * @param logger - a Logger instance
 * @returns the size of the object in bytes
 */
export async function sizeOfObject(url: string, token: string, logger: Logger): Promise<number> {
  logger.debug(`Reading size of data at ${url}`);
  const parsed = new URL(url);
  const protocol = parsed.protocol.toLowerCase().replace(/:$/, '');
  let result;
  try {
    let res;
    switch (protocol) {
      case 's3':
        const s3 = objectStoreForProtocol('s3');
        res = await s3.headObject(url);
        result = res.contentLength ?? 0;
        break;

      default:

        const headers = token ? { authorization: `Bearer ${token}` } : {};
        res = await headWithTimeoutRetries(url, headers, logger);
        result = parseInt(res.headers['content-length'], 10);
        if (Number.isNaN(result)) {
          logger.warn(`No Content-Length returned for ${url}`);
          result = 0;
        }
        break;
    }
  } catch (e) {
    logger.error(e);
    result = 0;
  }

  logger.debug(`ContentLength: ${result} for ${url}`);
  return result;
}

/**
 * Map the inputs through the given async function with at most `concurrency` calls in flight.
 * If a call fails no further inputs are started, and once the calls already in flight have
 * finished the first error is rethrown.
 *
 * @param inputs - the values to map
 * @param concurrency - the maximum number of concurrent calls to `fn`
 * @param fn - the async function to apply to each input (and its index)
 * @returns the results in the same order as the inputs
 */
async function mapWithConcurrency<T, R>(
  inputs: T[],
  concurrency: number,
  fn: (input: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(inputs.length);
  let next = 0;
  let failure: { error: unknown } | undefined;
  const worker = async (): Promise<void> => {
    while (!failure && next < inputs.length) {
      const index = next;
      next += 1;
      try {
        results[index] = await fn(inputs[index], index);
      } catch (error) {
        failure ??= { error };
      }
    }
  };
  const workerCount = Math.min(concurrency, inputs.length);
  await Promise.all(Array.from({ length: workerCount }, worker));
  if (failure) {
    throw failure.error;
  }
  return results;
}

/**
 * Get the urls of the STAC items contained in the STAC catalogs returned in a work item update
 * @param results - the url(s) of the STAC catalog(s) returned in the work item update
 * @returns
 */
export async function outputStacItemUrls(results: string[]):
Promise<string[]> {
  let urls: string[] = [];
  for (const catalogUrl of results) {
    const stacItemUrls = await getCatalogItemUrls(catalogUrl);

    urls = urls.concat(stacItemUrls);
  }
  return urls;
}

/**
 * Get the sizes of all the data items/granules returned for the WorkItem - one size per
 * STAC item, in the same order as the items in the result catalogs (and so the same order
 * as `outputStacItemUrls`). An item with more than one data file gets the sum of their sizes.
 *
 * Sizes not provided by the service are looked up from the item's data files. S3 objects
 * are always looked up, since that is cheap. HTTP(S) URLs (e.g., the source granule URLs output
 * by query-cmr, often behind Earthdata Login) are only looked up when `lookUpHttpSizes` is true,
 * since those requests are slow and the sizes are only needed to enforce batch size limits.
 * Sizes that are not looked up are reported as 0.
 *
 * @param update - information about the work item update
 * @param operation - the DataOperation for the user's request
 * @param logger - the Logger for the request
 * @param lookUpHttpSizes - whether to make HEAD requests for missing sizes of HTTP(S) URLs
 * @returns the size in bytes of each output item
 */
export async function resultItemSizes(
  update: WorkItemUpdate,
  operation: object,
  logger: Logger,
  lookUpHttpSizes: boolean,
): Promise<number[]> {
  let outputItemSizes = [];
  if (update.outputItemSizes?.every(s => s > 0)) {
    // if all the granules sizes were provided by the service then just use them, otherwise
    // get the ones that were not provided
    // eslint-disable-next-line prefer-destructuring
    outputItemSizes = update.outputItemSizes;
  } else if (update.results) {
    const encrypter = createEncrypter(env.sharedSecretKey);
    const decrypter = createDecrypter(env.sharedSecretKey);
    const op = new DataOperation(operation, encrypter, decrypter);
    const token = op.unencryptedAccessToken;
    const concurrency = env.objectSizeRequestConcurrency;

    const catalogsItems = await mapWithConcurrency(update.results, concurrency, readCatalogItems);
    const items = catalogsItems.flat();
    outputItemSizes = await mapWithConcurrency(items, concurrency, async (item, index) => {
      // use the value provided by the service if available
      const serviceProvidedSize = update.outputItemSizes?.[index];
      if (serviceProvidedSize && serviceProvidedSize > 0) {
        return serviceProvidedSize;
      }

      const links = getItemDataFileLinks(item)
        .filter((link) => lookUpHttpSizes || link.toLowerCase().startsWith('s3://'));
      let size = 0;
      for (const link of links) {
        size += await exports.sizeOfObject(link, token, logger);
      }
      return size;
    });
  }
  return outputItemSizes.map(Math.floor);
}

/**
 *
 * @param jobID - the UUID associated with the job
 * @param stepIndex - the index of the step in the workflow
 * @param batchID - The ID of the batch to use when creating the catalog
 * @param sourceCollection - The CMR collection concept ID
 * @param stacItemUrls - links to the STAC item files for the catalog
 * @returns the URL to resulting STAC catalog
 */
async function createStacCatalogForBatch(
  jobID: string,
  stepIndex: number,
  batchID: number,
  sourceCollection: string,
  stacItemUrls):
  Promise<string> {
  const catalogUrl =
    `s3://${env.artifactBucket}/${jobID}/batches/${stepIndex}/${batchID}/catalog.json`;

  const sourceUrl = `${process.env.CMR_ENDPOINT}/search/concepts/${sourceCollection}`;

  const sourceLink = {
    'rel': 'harmony_source',
    'href': sourceUrl,
  };

  const itemLinks = stacItemUrls.map((url) => {
    return {
      'rel': 'item',
      'href': url,
      'type': 'application/json',
      'title': 'data item',
    };
  });

  const links = [sourceLink, ...itemLinks];

  const catalog = {
    'stac_version': '1.0.0-beta.2',
    'stac_extensions': [],
    'id': uuid(),
    'links': links,
    'description': `CMR collection ${sourceCollection} granules`,
  };

  const s3 = objectStoreForProtocol('s3');
  await s3.upload(JSON.stringify(catalog, null, 2), catalogUrl, null, 'application/json');

  return catalogUrl;
}

/**
 * Create a STAC catalog for a batch then create an aggregating work item to process it
 *
 * @param tx - the database transaction
 * @param workflowStep - the step in the workflow that needs batching
 * @param batch - the Batch to process
 * @param logger - the Logger for the request
 *
 * @returns true if a new work item was created
 */
async function createCatalogAndWorkItemForBatch(
  tx: Transaction, workflowStep: WorkflowStep, batch: Batch, logger: Logger,
): Promise<boolean> {
  const { jobID, serviceID, stepIndex } = workflowStep;
  const batchItemUrls = await getItemUrlsForJobServiceBatch(tx, jobID, serviceID, batch.batchID);
  if (batchItemUrls && batchItemUrls.length > 0) {
    // create STAC catalog for the batch
    const catalogUrl = await createStacCatalogForBatch(
      jobID,
      stepIndex,
      batch.batchID,
      workflowStep.collectionsForOperation()[0],
      batchItemUrls);

    // create a work item for the batch
    // TODO add calculation for source_items_size here
    const newWorkItem = new WorkItem({
      jobID,
      serviceID,
      status: WorkItemStatus.READY,
      stacCatalogLocation: catalogUrl,
      workflowStepIndex: workflowStep.stepIndex,
    });
    workflowStep.workItemCount += 1;
    await workflowStep.save(tx);

    await incrementReadyCount(tx, jobID, serviceID);
    await newWorkItem.save(tx);

    // ask the scheduler to schedule the new work item
    await makeWorkScheduleRequest(serviceID);

    return true;
  } else {
    logger.warn('Attempted to construct a work item for a batch, but there were no valid items in the batch.');
  }
  return false;
}

/**
 * Generate batches for results returned by a service to be used by a subsequent aggregating step.
 *
 * @param tx - The database transaction
 * @param logger - a Logger instance
 * @param workflowStep - The step in the workflow that needs batching
 * @param stacItemUrls - An array of paths to STAC items
 * @param itemSizes - An array of item sizes
 * @param workItemSortIndex - The sort index of the parent work item (if set)
 * @param workItemStatus - The status update for the work item
 * @param allWorkItemsForStepComplete - true if all the work items for the current step are complete
 *
 * @returns true if it created a new work item
 */
export async function handleBatching(
  tx: Transaction,
  logger: Logger,
  workflowStep: WorkflowStep,
  stacItemUrls: string[],
  itemSizes: number[],
  workItemSortIndex: number,
  workItemStatus: WorkItemStatus,
  allWorkItemsForStepComplete: boolean)
  : Promise<boolean> {
  const { jobID, serviceID } = workflowStep;
  let { maxBatchInputs, maxBatchSizeInBytes } = workflowStep;
  let didCreateWorkItem = false;
  maxBatchInputs = maxBatchInputs || env.maxBatchInputs;
  maxBatchSizeInBytes = maxBatchSizeInBytes || env.maxBatchSizeInBytes;

  // compute the starting sortIndex to assign to the first new batch item
  let startIndex = workItemSortIndex;
  if (!startIndex && (startIndex != 0)) {
    startIndex = await getMaxSortIndexForJobServiceBatch(
      tx,
      jobID,
      serviceID,
    );
    if (startIndex == null) {
      startIndex = 0;
    } else {
      startIndex += 1;
    }
  }

  // Create new batch items for the STAC items in the results. This looping only works for
  // query-cmr (currently) because query-cmr items do not impart their sort indices
  // and are worked sequentially and with the same output ordering, and so we can
  // just increment the sort index by 1 for each item returned. If an intermediate step has
  // a sort index and can produce multiple outputs from a single work item we'll need to
  // change this logic.
  if (stacItemUrls.length === 0 || workItemStatus === WorkItemStatus.FAILED) {
    logger.error(`Work item status is ${workItemStatus} and stacItemUrls is ${stacItemUrls}, so creating a dummy batch item`);
    // Add a dummy item
    const batchItem = new BatchItem({
      jobID,
      serviceID,
      itemSize: 0,
      sortIndex: startIndex,
    });
    await batchItem.save(tx);
  } else {
    let indexIncrement = 0;
    for (const url of stacItemUrls) {
      const sortIndex = startIndex + indexIncrement;
      const batchItem = new BatchItem({
        jobID,
        serviceID,
        stacItemUrl: url,
        itemSize: itemSizes[indexIncrement],
        sortIndex,
      });
      indexIncrement += 1;
      await batchItem.save(tx);
    }
  }

  // assign batch items to batches
  // we lock the rows that we select here from `batch_items` to prevent multiple threads from
  // attempting to create new rows in the `batches` table for the same batch
  const batchItems = await getByJobServiceBatch(tx, jobID, serviceID, null, true);
  let index = 0;
  let nextSortIndex: number;
  // get the most recent batch so we can try to assign new items to it
  let currentBatch = await withHighestBatchIDForJobService(tx, jobID, serviceID);
  // keep track of how big the batch is in terms of number of items and total size of the
  // items in bytes
  let currentBatchSize = 0;
  let currentBatchCount = 0;
  if (currentBatch) {
    const { sum, count } = await getCurrentBatchSizeAndCount(tx, jobID, serviceID, currentBatch.batchID);
    currentBatchSize = sum;
    currentBatchCount = count;
  }
  // assign the new batch items to the most recent batch until it gets full. create a new
  // batch if necessary - this becomes the most recent batch
  while (index < batchItems.length) {
    if (currentBatch) {
      // figure out what the next sort index in the batch should be
      nextSortIndex = 0;
      const batchItem = batchItems[index];
      // if there are already items in this batch use (highest sort index in the batch) + 1
      const maxSortIndex = await getMaxSortIndexForJobServiceBatch(
        tx,
        jobID,
        serviceID,
        currentBatch.batchID);
      if (maxSortIndex == null) {
        // the batch has no items in it, try to get the max sort index from the previous batch
        // (if there was one)
        if (currentBatch.batchID > 0) {
          const prevMaxSortIndex = await getMaxSortIndexForJobServiceBatch(
            tx,
            jobID,
            serviceID,
            currentBatch.batchID - 1,
          );
          if (prevMaxSortIndex == null) {
            const errMsg = `Could not find next sort index for batch ${currentBatch.batchID}`;
            logger.error(errMsg);
            throw new Error(errMsg);
          } else {
            nextSortIndex = prevMaxSortIndex + 1;
          }
        } else {
          // this is the first batch and it is empty so the next sort index should be 0
          nextSortIndex = 0;
        }
      } else {
        nextSortIndex = maxSortIndex + 1;
      }

      if (batchItem.sortIndex === nextSortIndex) {
        if (currentBatchSize + batchItem.itemSize <= maxBatchSizeInBytes
          && currentBatchCount + 1 <= maxBatchInputs) {
          // add the batch item to the batch
          batchItem.batchID = currentBatch.batchID;
          await batchItem.save(tx);
          currentBatchSize += batchItem.itemSize;
          if (batchItem.stacItemUrl) { // only count successful work items being added to the batch
            currentBatchCount += 1;
          }
          index += 1;
          // check to see if the batch is full
          if (currentBatchCount === maxBatchInputs || currentBatchSize === maxBatchSizeInBytes) {
            // create STAC catalog and next work item for the current batch
            didCreateWorkItem = await createCatalogAndWorkItemForBatch(tx, workflowStep, currentBatch, logger) || didCreateWorkItem;
            currentBatch.isProcessed = true;
            // create a new batch
            const newBatch = new Batch({
              jobID,
              serviceID,
              batchID: currentBatch.batchID + 1,
            });
            await newBatch.save(tx);

            // make the new batch the current batch
            currentBatch = newBatch;
            currentBatchCount = 0;
            currentBatchSize = 0;
          }
        } else {
          if (currentBatchSize + batchItem.itemSize > maxBatchSizeInBytes) {
            logger.info(`Batch is complete because next item exceeded batch file size limits: ${currentBatchSize + batchItem.itemSize} is greater than ${maxBatchSizeInBytes}`);
          } else if (currentBatchCount + 1 > maxBatchInputs) {
            logger.info(`Batch is complete because we cannot add another input item - max items is ${maxBatchInputs} and currentBatchCount is ${currentBatchCount}`);
          } else {
            logger.error(`Batch construction is broken: current batch size: ${currentBatchSize}, item size: ${batchItem.itemSize}, max size: ${maxBatchSizeInBytes}, current batch count: ${currentBatchCount}, max inputs: ${maxBatchInputs}`);
          }
          // create STAC catalog and next work item for the current batch
          didCreateWorkItem = await createCatalogAndWorkItemForBatch(tx, workflowStep, currentBatch, logger) || didCreateWorkItem;
          currentBatch.isProcessed = true;

          // create a new batch
          const newBatch = new Batch({
            jobID,
            serviceID,
            batchID: currentBatch.batchID + 1,
          });
          await newBatch.save(tx);
          batchItem.batchID = newBatch.batchID;
          await batchItem.save(tx);
          // make the new batch the current batch
          currentBatch = newBatch;
          currentBatchCount = 1;
          currentBatchSize = batchItem.itemSize;
          index += 1;
        }
      } else {
        break;
      }
    } else {
      // no current batch so create a new one
      const newBatch = new Batch({
        jobID,
        serviceID,
        batchID: 0,
      });
      await newBatch.save(tx);
      currentBatch = newBatch;
      currentBatchCount = 0;
      currentBatchSize = 0;
      nextSortIndex = 0;
    }
  }

  // if this is the last work item for the step just before aggregation, save the catalog
  // and create a new aggregating work item unless we already did above due to the batch
  // being full
  if (allWorkItemsForStepComplete && !currentBatch.isProcessed) {
    didCreateWorkItem = await createCatalogAndWorkItemForBatch(tx, workflowStep, currentBatch, logger) || didCreateWorkItem;
  }
  return didCreateWorkItem;
}

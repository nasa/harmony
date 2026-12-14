import * as fs from 'fs';
import * as path from 'path';

import * as yaml from 'js-yaml';
import _, { get as getIn } from 'lodash';

import { Conjunction, isInteger, listToText } from '@harmony/util/string';

import { addCollectionsToServicesByAssociation } from '../../middleware/service-selection';
import { CmrCollection } from '../../util/cmr';
import { allowsAny, isMimeTypeAccepted } from '../../util/content-negotiation';
import env from '../../util/env';
import { HttpError, NotFoundError, ServerError } from '../../util/errors';
import logger from '../../util/log';
import DataOperation from '../data-operation';
import RequestContext from '../request-context';
import BaseService, { conditionToOperationField, ServiceConfig, ServiceStep } from './base-service';
import HttpService from './http-service';
import TurboService from './turbo-service';

let serviceConfigs: ServiceConfig<unknown>[] = null;

/**
 * Converts the !Env directive in services.yml to either a string or a number
 * @param envDirective - The !Env directive
 */
function parseEnvironmentDirective(envDirective: string): string | number {
  const regex = /\$\{(\w+)\}/g;
  const strValue: string | number = envDirective.replace(regex, (v) => {
    const parameter = _.camelCase(v);
    return env[parameter.match(/\w+/) as unknown as string]
      || process.env[v.match(/\w+/) as unknown as string]
      || '';
  });

  if (isInteger(strValue)) {
    return parseInt(strValue, 10);
  }
  return strValue;
}

/**
 * Update the given service configuration collections to empty array if it is undefined.
 */
function updateCollectionsConfig(config: ServiceConfig<unknown>): void {
  if (config.collections === undefined) {
    config.collections = [];
  }
  const variableName = `${config.name.toUpperCase().replace(/-/g, '_')}_COLLECTIONS`;
  const collectionString = process.env[variableName];
  if (collectionString) {
    const collections = collectionString.split(',');
    const serviceCollections = collections.map((c) => ({ id: c }));
    config.collections.push(...serviceCollections);
  }
}

/**
 * Loads the services configuration from the given file.
 * @param cmrEndpoint - The CMR endpoint url
 * @param fileName - The path to the services configuration file
 * @param includeDisabled - Whether to include services whose enabled flag is not true, e.g. to
 *   validate every service in the file (default: false)
 * @returns the parsed services configuration
 */
export function loadServiceConfigsFromFile(
  cmrEndpoint: string, fileName: string, includeDisabled = false,
): ServiceConfig<unknown>[] {
  // Setup a type, !Env, that when placed in front of a string resolves substrings like
  // "${some_env_var}" to the corresponding environment variable
  const EnvType = new yaml.Type('!Env', {
    kind: 'scalar',
    resolve: (data): boolean => data,
    construct: (data): string | number => parseEnvironmentDirective(data),
  });

  // Load the config - either from an env var or failing that from the services-<HARMONY_ENV>.yml file.
  // This allows us to use a configmap in k8s instead of reading the file system.
  const buffer = env.servicesYml ? Buffer.from(env.servicesYml, 'base64')
    : fs.readFileSync(path.join(__dirname, fileName));
  const schema = yaml.DEFAULT_SCHEMA.extend([EnvType]);
  const envConfigs = yaml.load(buffer.toString(), { schema: schema as never });
  // A service with no enabled flag is enabled. Otherwise it must be exactly true so that a value
  // like `!Env ${EXAMPLE_SERVICES}` matches the exact 'true' checks used elsewhere (e.g. server.ts)
  const configs = envConfigs[cmrEndpoint]
    .filter((config) => includeDisabled
      || config.enabled === undefined || config.enabled === true || config.enabled === 'true');
  configs.forEach(sc => updateCollectionsConfig(sc));
  return configs;
}

/**
 * Loads the services configuration file.
 * @param cmrEndpoint - The CMR endpoint url
 * @param includeDisabled - Whether to include services whose enabled flag is not true
 *   (default: false)
 * @returns the parsed services configuration
 */
export function loadServiceConfigs(cmrEndpoint: string, includeDisabled = false): ServiceConfig<unknown>[] {
  if (cmrEndpoint.match(/.*uat.*/)) {
    return loadServiceConfigsFromFile(cmrEndpoint, '../../../../../config/services-uat.yml', includeDisabled);
  }
  return loadServiceConfigsFromFile(cmrEndpoint, '../../../../../config/services-prod.yml', includeDisabled);
}

/**
 * Validate step operations
 *
 * @param config - The service configuration to validate
 * @param stepIndex - The step number
 */
export function validateStepOperations(config: ServiceConfig<unknown>, step: ServiceStep): string {
  if (step.operations) {
    for (const op of step.operations) {
      // validate that the `capabilities` section includes the operation and that the operation
      // is one of the known operations
      let shouldThrow = false;
      switch (op) {
        case 'concatenate':
          shouldThrow = !config.capabilities?.concatenation;
          break;
        case 'dimensionSubset':
          shouldThrow = !config.capabilities?.subsetting?.dimension;
          break;
        case 'extend':
          shouldThrow = !config.capabilities?.extend;
          break;
        case 'reformat':
          // reformat is checked elsewhere
          break;
        case 'reproject':
          shouldThrow = !config.capabilities?.reprojection;
          break;
        case 'shapefileSubset':
          shouldThrow = !config.capabilities?.subsetting?.shape;
          break;
        case 'spatialSubset':
          shouldThrow = !config.capabilities?.subsetting?.bbox;
          break;
        case 'temporalSubset':
          shouldThrow = !config.capabilities?.subsetting?.temporal;
          break;
        case 'variableSubset':
          shouldThrow = !config.capabilities?.subsetting?.variable;
          break;
        default:
          return `Service ${config.name} step with image ${step.image} has invalid operation '${op}'.`;
      }
      if (shouldThrow) {
        return `Service ${config.name} step with image ${step.image} has operation '${op}' which is not included in capabilities.`;
      }
    }
  }

  return null;
}

/**
 * Throws an error if the steps configuration is invalid. Logs a warning if configuration will be ignored.
 * @param config - The service configuration to validate
 */
function validateServiceConfigSteps(config: ServiceConfig<unknown>): void {
  const steps = config.steps || [];
  for (const step of steps) {
    const maxBatchInputs = step.max_batch_inputs;
    if (maxBatchInputs !== undefined) {
      if (!_.isInteger(maxBatchInputs)) {
        throw new TypeError(`Invalid max_batch_inputs ${maxBatchInputs}. Max batch inputs must be an integer greater than or equal to 1.`);
      }
      if (maxBatchInputs <= 0) {
        throw new TypeError(`Invalid max_batch_inputs ${maxBatchInputs}. Max batch inputs must be greater than or equal to 1.`);
      }
      if (maxBatchInputs > env.maxGranuleLimit) {
        logger.warn(`Service ${config.name} attempting to allow more than the max allowed granules in a batch. `
          + `Configured to use ${maxBatchInputs}, but will be limited to ${env.maxGranuleLimit}`);
      }
    }
    if (step.image.match(/harmonyservices\/query\-cmr:.*/) && !step.is_sequential) {

      throw new TypeError(`Invalid is_sequential ${step.is_sequential}. query-cmr steps must always have sequential = true.`);
    }

    // validate that the operations included in the step are listed in capabilities
    const errMsg = validateStepOperations(config, step);
    if (errMsg) {
      throw new TypeError(errMsg);
    }

    // all operations except 'reformat' can be used in 'exists' conditions
    const existsOps = Object.keys(conditionToOperationField).filter(op => op != 'reformat');

    if (step.conditional?.exists) {
      for (const op of step.conditional.exists) {
        if (!existsOps.includes(op)) {
          throw new TypeError(`Service ${config.name} step with image ${step.image} has invalid exists conditional '${op}'.`);
        }
      }
    }

    // validate that the conditional format is actually supported by the service chain
    if (step.conditional?.format) {
      for (const fmt of step.conditional.format) {
        if (fmt !== '' && !(config.capabilities?.output_formats && config.capabilities.output_formats.includes(fmt))) {
          throw new TypeError(`Service ${config.name} step with image ${step.image} has format conditional '${fmt}' which is not included in capabilities.`);
        }
      }
    }

  }
}

/**
 * Returns the output formats a service can be matched to. This is the service's
 * capabilities.output_formats restricted to the formats allowed by any format requirements,
 * since a service with a format requirement may only be invoked for one of those formats.
 * @param config - The service configuration
 * @returns The output formats the service can be matched to
 */
function getMatchableOutputFormats(config: ServiceConfig<unknown>): string[] {
  const outputFormats: string[] = getIn(config, 'capabilities.output_formats', []);
  const formatRequirements = (config.requirements ?? []).filter((r) => r.format);
  return outputFormats.filter((f) => formatRequirements.every((r) => r.format.includes(f)));
}

/**
 * Returns a message for each inconsistency between a service's format requirements and its
 * output formats. A service with format requirements can only be matched to output formats
 * listed in all of them, so every advertised output format must be reachable. Otherwise anything
 * reading capabilities.output_formats (e.g. the capabilities endpoint) would list formats the
 * service can never produce.
 * @param config - The service configuration to check
 * @returns a list of messages, empty if the configuration is consistent
 */
export function getFormatRequirementMismatches(config: ServiceConfig<unknown>): string[] {
  const formatRequirements = (config.requirements ?? []).filter((r) => Array.isArray(r.format));
  if (formatRequirements.length === 0) {
    return [];
  }

  const messages = [];
  const outputFormats: string[] = config.capabilities?.output_formats ?? [];
  const requiredFormats = _.uniq(formatRequirements.flatMap((r) => r.format));
  for (const fmt of requiredFormats) {
    if (!outputFormats.includes(fmt)) {
      messages.push(`Format requirement '${fmt}' is not included in capabilities.output_formats.`);
    }
  }

  // This also catches format requirements with no format in common
  const matchableFormats = getMatchableOutputFormats(config);
  for (const fmt of outputFormats) {
    if (!matchableFormats.includes(fmt)) {
      messages.push(`Output format '${fmt}' is listed in capabilities.output_formats, but the format requirements mean the service can never produce it.`);
    }
  }

  // A step conditional that only lists unreachable formats (including '' for no format
  // requested) would never be met
  for (const step of config.steps ?? []) {
    const conditionalFormats = step.conditional?.format;
    if (conditionalFormats && !conditionalFormats.some((f) => matchableFormats.includes(f))) {
      messages.push(`Step with image ${step.image} has a format conditional that can never be met because of the format requirements.`);
    }
  }
  return messages;
}

/**
 * Throws an error if the steps configuration is invalid. Logs a warning if configuration will be ignored.
 * @param config - The service configuration to validate
 */
function validateServiceConfigRequirementsField(config: ServiceConfig<unknown>): void {
  const requirements = config.requirements || [];
  for (const requirement of requirements) {
    const validKeys = ['exists', 'format'];
    for (const key of Object.keys(requirement)) {
      if (!validKeys.includes(key)) {
        throw new TypeError(`Service ${config.name} has invalid requirement key '${key}'. Valid keys are: ${validKeys.join(', ')}`);
      }
    }

    if (requirement.exists) {
      for (const op of requirement.exists) {
        if (!(op in conditionToOperationField)) {
          throw new TypeError(`Service ${config.name} has invalid exists requirement '${op}'.`);
        }
      }
    }

    // Check for the key rather than a truthy value so that e.g. `format:` with no value is rejected
    if (requirement.format !== undefined) {
      if (!Array.isArray(requirement.format) || requirement.format.length === 0) {
        throw new TypeError(`Service ${config.name} has a format requirement that is not a non-empty list of formats.`);
      }
    }
  }

  // Inconsistencies between format requirements and output formats don't stop harmony from
  // starting. They are reported as errors by the compare-services script run on pull requests.
  for (const message of getFormatRequirementMismatches(config)) {
    logger.warn(`Service ${config.name}: ${message}`);
  }
}

/**
 * Throws an error if the configuration is invalid. Logs a warning if configuration will be ignored.
 * @param config - The service configuration to validate
 */
export function validateServiceConfig(config: ServiceConfig<unknown>): void {
  const variableName = `${config.name.toUpperCase().replace(/-/g, '_')}_COLLECTIONS`;
  const collectionString = process.env[variableName];
  if (!collectionString) {
    if (!config.capabilities.all_collections) {
      if (config.umm_s === undefined || config.umm_s === '' || typeof config.umm_s !== 'string') {
        throw new ServerError(`There must be one and only one umm_s record configured as a string for harmony service: ${config.name}`);
      }

      for (const coll of config.collections) {
        if (coll && (!coll.variables && !coll.granule_limit)) {
          throw new ServerError(`Collections cannot be configured for harmony service: ${config.name}, use umm_s instead.`);
        }
      }
    }
  } else {
    logger.warn(`Collections are manually set using environment variable for service ${config.name} with collections ${JSON.stringify(config.collections)}`);
  }

  validateServiceConfigSteps(config);
  validateServiceConfigRequirementsField(config);
}

/**
 * Returns the service configuration. Makes a clone copy so that a caller cannot
 * mutate the service configs used in this namespace.
 *
 * @returns a copy of the service configurations
 */
export function getServiceConfigs(): ServiceConfig<unknown>[] {
  return _.cloneDeep(serviceConfigs);
}

// Load config at require-time to ensure presence / validity early
serviceConfigs = loadServiceConfigs(env.cmrEndpoint);
serviceConfigs.forEach(validateServiceConfig);
export const serviceNames = serviceConfigs.map((c) => c.name);

/**
 * Reset the service configuration so that new environment variable values
 * can be applied to services.yml.
 */
export function resetServiceConfigs(): void {
  serviceConfigs = loadServiceConfigs(env.cmrEndpoint);
}

const serviceTypesToServiceClasses = {
  http: HttpService,
  turbo: TurboService,
};

/**
 * For a given list of collections, return a list of collection concept ids that have Harmony services defined via
 * the umm-s associations in services.yml. This is used to filter out any collections that do not have services associated,
 * so we only deal with collections that are applicable to Harmony services.
 * @param collections - an initial list of collections
 * @returns a list of collection concept ids that have Harmony serices
 */
export function harmonyCollections(
  collections: CmrCollection[],
): string[] {
  const allServiceConfigs = addCollectionsToServicesByAssociation(collections);
  return _.flatten(allServiceConfigs.map((c) => c.collections.map((sc) => sc.id)));
}

/**
 * Given a service configuration from services.yml and an operation, returns a
 * Service object for invoking that operation using the given service
 * @param serviceConfig - The configuration from services.yml
 * @param operation - The operation to perform
 * @returns An appropriate service for the given config
 * @throws NotFoundError - If no appropriate service can be found
 */
export function buildService(
  serviceConfig: ServiceConfig<unknown>,
  operation: DataOperation,
): BaseService<unknown> {
  const ServiceClass = serviceTypesToServiceClasses[serviceConfig.type.name];
  if (!ServiceClass) {
    throw new NotFoundError(`Could not find an appropriate service class for type "${serviceConfig.type}"`);
  }

  return new ServiceClass(serviceConfig, operation);
}

/**
 * Returns any services that support concatenation from the list of configs
 *
 * @param configs - The potential matching service configurations
 * @returns any configurations that support concatenation
 */
function supportsConcatenation(configs: ServiceConfig<unknown>[]): ServiceConfig<unknown>[] {
  return configs.filter((config) => getIn(config, 'capabilities.concatenation', false));
}

/**
 * Returns true if all of the collections in the given operation can be operated on by
 * the given service.
 *
 * @param operation - The operation to match
 * @param serviceConfig - A configuration for a single service from services.yml
 * @returns true if all collections in the operation are compatible with the service and
 *     false otherwise
 */
function isCollectionMatch(
  operation: DataOperation,
  context: RequestContext,
  serviceConfig: ServiceConfig<unknown>,
): boolean {
  return serviceConfig.capabilities?.all_collections || context.collectionIds.every((collectionId) => {
    return serviceConfig.collections?.map((sc) => sc.id).includes(collectionId);
  });
}

/**
 * Returns the output formats the user specifically requested, either via the format
 * parameter or the accept header. Wildcard mime-types such as * / * or image/* are not
 * considered a request for a specific format.
 * @param operation - The operation to perform.
 * @param context - Additional context that's not part of the operation, but influences the
 *     choice regarding the service to use
 * @returns The specifically requested output formats
 */
function getSpecificallyRequestedFormats(
  operation: DataOperation, context: RequestContext,
): string[] {
  if (operation.outputFormat) {
    return [operation.outputFormat];
  }
  return (context.requestedMimeTypes ?? []).filter((m) => !m.includes('*'));
}

/**
 * Returns the services that can be used based on the requested format
 * @param format - Additional context that's not part of the operation, but influences the
 *    choice regarding the service to use
 * @param configs - The configuration to use for finding the operation, with all
 *    variables resolved (default: the contents of services.yml)
 * @returns An object with two properties - service and format for the service and format
 * that should be used to fulfill the given request context
 */
function selectServicesForFormat(
  format: string, configs: ServiceConfig<unknown>[],
): ServiceConfig<unknown>[] {
  return configs.filter((config) => {
    const supportedFormats = getMatchableOutputFormats(config);
    return supportedFormats.find((f) => isMimeTypeAccepted(f, format));
  });
}

/**
 * Returns the format to use based on the operation, request context, and service configs
 * @param operation - The operation to perform.
 * @param context - Additional context that's not part of the operation, but influences the
 *     choice regarding the service to use
 * @param configs - All service configurations that have matched up to this call
 * @returns The output format to use
 */
function selectFormat(
  operation: DataOperation, context: RequestContext, configs: ServiceConfig<unknown>[],
): string {
  let { outputFormat } = operation;
  if (!outputFormat && context.requestedMimeTypes && context.requestedMimeTypes.length > 0) {
    for (const mimeType of context.requestedMimeTypes) {
      const services = selectServicesForFormat(mimeType, configs);
      // Any of the provided services will work for the mimetype, but we only need to
      // check the first service to determine which format matches that. This is needed
      // to match a wildcard mime-type like */* or image/* to a format to request on the
      // backend service.
      if (services && services.length > 0) {
        const supportedFormats = getMatchableOutputFormats(services[0]);
        outputFormat = supportedFormats.find((f) => isMimeTypeAccepted(f, mimeType));
      }
      if (outputFormat) break;
    }
  }
  return outputFormat;
}

/**
 * Returns true if the operation requires reformatting
 * @param operation - The operation to perform.
 * @param context - Additional context that's not part of the operation, but influences the
 *     choice regarding the service to use
 * @returns true if the provided operation requires reformatting and false otherwise
 */
function requiresReformatting(operation: DataOperation, context: RequestContext): boolean {
  if (operation.outputFormat) {
    return true;
  }

  // An empty list means the accept header was present but allowed no formats at all, which
  // requires a reformat that no service can perform
  if (context.requestedMimeTypes) {
    const anyMimeTypes = context.requestedMimeTypes.filter((m) => allowsAny(m));
    if (anyMimeTypes.length === 0) {
      return true;
    }
  }

  return false;
}

/**
 * Returns the output formats the user requested if the operation requires reformatting
 * @param operation - The operation to perform.
 * @param context - Additional context that's not part of the operation, but influences the
 *     choice regarding the service to use
 * @returns the requested output formats, or an empty list if reformatting is not required
 */
function getRequestedFormats(operation: DataOperation, context: RequestContext): string[] {
  if (!requiresReformatting(operation, context)) {
    return [];
  }
  return operation.outputFormat ? [operation.outputFormat] : context.requestedMimeTypes;
}

/**
 * Returns true if the operation requires concatenation
 * @param operation - The operation to perform.
 * @returns true if the provided operation requires concatenation and false otherwise
 */
function requiresConcatenation(operation: DataOperation): boolean {
  return operation.shouldConcatenate;
}

/**
 * Returns true if the operation requires variable subsetting
 * @param context - Additional context that's not part of the operation, but influences the
 *     choice regarding the service to use
 * @returns true if the provided operation requires variable subsetting and false otherwise
 */
function requiresVariableSubsetting(context: RequestContext): boolean {
  return context.requestedVariables?.length > 0;
}

/**
 * Returns any services that support variable subsetting from the list of configs
 * @param configs - The potential matching service configurations
 * @returns Any configurations that support variable subsetting
 */
function supportsVariableSubsetting(configs: ServiceConfig<unknown>[]): ServiceConfig<unknown>[] {
  return configs.filter((config) => getIn(config, 'capabilities.subsetting.variable', false));
}

/**
 * Returns true if the operation requires spatial subsetting
 * @param operation - The operation to perform.
 * @returns true if the provided operation requires spatial subsetting
 */
function requiresSpatialSubsetting(operation: DataOperation): boolean {
  return operation.shouldSpatialSubset;
}

/**
 * Returns any services that support spatial subsetting from the list of configs
 * @param configs - The potential matching service configurations
 * @returns Any configurations that support spatial subsetting
 */
function supportsSpatialSubsetting(configs: ServiceConfig<unknown>[]): ServiceConfig<unknown>[] {
  return configs.filter((config) => getIn(config, 'capabilities.subsetting.bbox', false));
}

/**
 * Returns true if the operation requires reprojection
 * @param operation - The operation to perform.
 * @returns true if the provided operation requires reprojection and false otherwise
 */
function requiresReprojection(operation: DataOperation): boolean {
  return operation.shouldReproject;
}

/**
 * Returns any services that support reprojection from the list of configs
 * @param configs - The potential matching service configurations
 * @returns Any configurations that support reprojection
 */
function supportsReprojection(configs: ServiceConfig<unknown>[]): ServiceConfig<unknown>[] {
  return configs.filter((config) => getIn(config, 'capabilities.reprojection', false));
}

/**
 * Returns true if the operation requires shapefile subsetting
 * @param operation - The operation to perform.
 * @returns true if the provided operation requires shapefile subsetting and false otherwise
 */
function requiresShapefileSubsetting(operation: DataOperation): boolean {
  return operation.shouldShapefileSubset;
}

/**
 * Returns any services that support shapefile subsetting from the list of configs
 * @param configs - The potential matching service configurations
 * @returns Any configurations that support shapefile subsetting
 */
function supportsShapefileSubsetting(configs: ServiceConfig<unknown>[]): ServiceConfig<unknown>[] {
  return configs.filter((config) => getIn(config, 'capabilities.subsetting.shape', false));
}

/**
 * Returns true if the operation requires temporal subsetting
 * @param operation - The operation to perform.
 * @returns true if the provided operation requires temporal subsetting and false otherwise
 */
function requiresTemporalSubsetting(operation: DataOperation): boolean {
  return operation.shouldTemporalSubset;
}

/**
 * Returns any services that support temporal subsetting from the list of configs
 * @param configs - The potential matching service configurations
 * @returns Any configurations that support temporal subsetting
 */
function supportsTemporalSubsetting(configs: ServiceConfig<unknown>[]): ServiceConfig<unknown>[] {
  return configs.filter((config) => getIn(config, 'capabilities.subsetting.temporal', false));
}

/**
 * Returns true if the operation requires dimension extension
 * @param operation - The operation to perform.
 * @returns true if the provided operation requires dimension extension and false otherwise
 */
function requiresExtend(operation: DataOperation): boolean {
  return operation.extendDimensions && operation.extendDimensions.length > 0;
}

/**
 * Returns any services that support dimension extension from the list of configs
 * @param configs - The potential matching service configurations
 * @returns Any configurations that support dimension extension
 */
function supportsExtend(configs: ServiceConfig<unknown>[]): ServiceConfig<unknown>[] {
  return configs.filter((config) => getIn(config, 'capabilities.extend', false));
}

/**
 * Returns true if the operation requires dimension subsetting
 * @param operation - The operation to perform.
 * @returns true if the provided operation requires dimension subsetting and false otherwise
 */
function requiresDimensionSubsetting(operation: DataOperation): boolean {
  return operation.shouldDimensionSubset;
}

/**
 * Returns any services that support dimension subsetting from the list of configs
 * @param configs - The potential matching service configurations
 * @returns Any configurations that support dimension subsetting
 */
function supportsDimensionSubsetting(configs: ServiceConfig<unknown>[]): ServiceConfig<unknown>[] {
  return configs.filter((config) => getIn(config, 'capabilities.subsetting.dimension', false));
}

/**
 * Returns true if the operation requires time averaging
 * @param operation - The operation to perform.
 * @returns true if the provided operation requires time averaging and false otherwise
 */
function requiresTimeAveraging(operation: DataOperation): boolean {
  return operation.shouldTimeAverage;
}

/**
 * Returns any services that support time averaging from the list of configs
 * @param configs - The potential matching service configurations
 * @returns Any configurations that support time averaging
 */
function supportsTimeAveraging(configs: ServiceConfig<unknown>[]): ServiceConfig<unknown>[] {
  return configs.filter((config) => getIn(config, 'capabilities.averaging.time', false));
}

/**
 * Returns true if the operation requires area averaging
 * @param operation - The operation to perform.
 * @returns true if the provided operation requires area averaging and false otherwise
 */
function requiresAreaAveraging(operation: DataOperation): boolean {
  return operation.shouldAreaAverage;
}

/**
 * Returns any services that support area averaging from the list of configs
 * @param configs - The potential matching service configurations
 * @returns Any configurations that support area averaging
 */
function supportsAreaAveraging(configs: ServiceConfig<unknown>[]): ServiceConfig<unknown>[] {
  return configs.filter((config) => getIn(config, 'capabilities.averaging.area', false));
}

/**
 * Rules out services by looking at the requirements field in the configuration
 * and removing services that have a required field in the operation that is not present.
 * For example, if a service has a requirement of exists: "variableSubset" and the operation
 * does not have a variable subset, then that service will be ruled out. Returns all
 * services not ruled out by the requirements check.
 *
 * @param operation - The operation to perform.
 * @param context - Additional context that's not part of the operation, but influences the
 *     choice regarding the service to use
 * @param configs - The potential matching service configurations
 * @returns Any configurations that pass the operation requirements check
 */
function hasAllRequiredOperations(
  operation: DataOperation, context: RequestContext, configs: ServiceConfig<unknown>[],
): ServiceConfig<unknown>[] {
  return configs.filter((config) =>
    (config.requirements ?? []).every((requirement) => {
      let reason: string;
      if (requirement.exists) {
        const matched = requirement.exists.some(
          (condition) => {
            // Variables are not part of the operation prior to service selection, so we need
            // to check the request context for them.
            if (condition === 'variableSubset') {
              return context.requestedVariables?.length > 0;
            }
            return operation[conditionToOperationField[condition]];
          },
        );
        if (!matched) {
          reason = `requires ${listToText(requirement.exists, Conjunction.OR)}`;
        }
      }

      if (!reason && requirement.format) {
        const requestedFormats = getSpecificallyRequestedFormats(operation, context);
        // Matchable formats are limited to output formats listed in every format requirement, so
        // a misconfigured service (e.g. requirements with no format in common) is never matched
        const matchableFormats = getMatchableOutputFormats(config);
        const matched = requestedFormats.some((f) => matchableFormats.includes(f));
        if (!matched) {
          reason = `requires reformatting to ${listToText(requirement.format, Conjunction.OR)}`;
        }
      }

      if (reason) {
        logger.silly(`Service ${config.name} eliminated because ${reason}`);
        context.eliminatedServices.push({
          service: config.name,
          reason,
        });
        return false;
      }

      // Empty requirement types are treated as satisfied.
      return true;
    }),
  );
}

export class UnsupportedOperation extends HttpError {
  operation: DataOperation;

  context: RequestContext;

  requestedOperations: string[];

  /**
   * @param operation - The operation to perform
   * @param context - Additional context that's not part of the operation
   * @param requestedOperations - Operations other than reformatting that were considered
   * @param requestedFormats - The output formats the user requested, if reformatting is required
   */
  constructor(
    operation: DataOperation,
    context: RequestContext,
    requestedOperations: string[],
    requestedFormats: string[] = [],
  ) {
    const collections = listToText(context.collectionIds);
    const operations = [...requestedOperations];
    if (requestedFormats.length > 0) {
      operations.push(`reformatting to ${listToText(requestedFormats, Conjunction.OR)}`);
    }

    let message = `no operations can be performed on ${collections}`;
    if (!operation.outputFormat && context.requestedMimeTypes?.length === 0) {
      // The accept header only listed mime-types with a quality value of 0, so the request can't
      // be satisfied regardless of any other operations
      message = `the Accept header does not allow any output format for ${collections}`;
    } else if (requestedOperations.length > 0) {
      message = `the requested combination of operations: ${listToText(operations)}`
        + ` on ${collections} is unsupported`;
    } else if (requestedFormats.length > 0) {
      // Only a format was requested, so don't describe it as a combination of operations
      message = `the requested output format ${listToText(requestedFormats, Conjunction.OR)}`
        + ` is not supported for ${collections}`;
    }
    if (context.eliminatedServices?.length > 0) {
      message += '. The following services may have matched if additional operations were requested: '
        + `${context.eliminatedServices.map((s) => `${s.service} ${s.reason}`).join(', ')}.`;
    }
    super(422, message);
    this.operation = operation;
    this.context = context;
    this.requestedOperations = operations;
  }
}

/**
 * Returns any services that support concatenation from the list of configs
 * @param operation - The operation to perform.
 * @param context - Additional context that's not part of the operation, but influences the
 *     choice regarding the service to use
 * @param configs - All service configurations that have matched up to this call
 * @param requestedOperations - Operations that have been considered in filtering out services up to
 *     this call
 * @returns Any service configurations that support concatenation
 */
function filterConcatenationMatches(
  operation: DataOperation,
  context: RequestContext,
  configs: ServiceConfig<unknown>[],
  requestedOperations: string[],
): ServiceConfig<unknown>[] {
  let matches = configs;
  if (requiresConcatenation(operation)) {
    requestedOperations.push('concatenation');
    matches = supportsConcatenation(configs);
  }

  if (matches.length === 0) {
    throw new UnsupportedOperation(operation, context, requestedOperations);
  }
  return matches;
}

/**
 * Returns any services that support the collection in the operation from the list of configs
 * @param operation - The operation to perform.
 * @param context - Additional context that's not part of the operation, but influences the
 *     choice regarding the service to use
 * @param configs - All service configurations that have matched up to this call
 * @param requestedOperations - Operations that have been considered in filtering out services up to
 *     this call
 * @returns Any service configurations that support the provided collection
 */
function filterCollectionMatches(
  operation: DataOperation,
  context: RequestContext,
  configs: ServiceConfig<unknown>[],
  requestedOperations: string[],
): ServiceConfig<unknown>[] {
  const matches = configs.filter((config) => isCollectionMatch(operation, context, config));
  if (matches.length === 0) {
    throw new UnsupportedOperation(operation, context, requestedOperations);
  }
  return matches;
}

/**
 * Returns any services that support variable subsetting from the list of configs
 * @param operation - The operation to perform.
 * @param context - Additional context that's not part of the operation, but influences the
 *     choice regarding the service to use
 * @param configs - All service configurations that have matched up to this call
 * @param requestedOperations - Operations that have been considered in filtering out services up to
 *     this call
 * @returns Any service configurations that support this operation based on variable
 * subsetting constraints
 */
function filterVariableSubsettingMatches(
  operation: DataOperation,
  context: RequestContext,
  configs: ServiceConfig<unknown>[],
  requestedOperations: string[],
): ServiceConfig<unknown>[] {
  let matches = configs;
  if (requiresVariableSubsetting(context)) {
    requestedOperations.push('variable subsetting');
    matches = supportsVariableSubsetting(configs);
  }

  if (matches.length === 0) {
    throw new UnsupportedOperation(operation, context, requestedOperations);
  }
  return matches;
}

/**
 * Returns any services that support variable subsetting from the list of configs
 * @param operation - The operation to perform.
 * @param context - Additional context that's not part of the operation, but influences the
 *     choice regarding the service to use
 * @param configs - All service configurations that have matched up to this call
 * @param requestedOperations - Operations that have been considered in filtering out services up to
 *     this call
 * @returns Any service configurations that could still support the request
 */
function filterOutputFormatMatches(
  operation: DataOperation,
  context: RequestContext,
  configs: ServiceConfig<unknown>[],
  requestedOperations: string[],
): ServiceConfig<unknown>[] {
  let services = [];
  const requestedFormats = getRequestedFormats(operation, context);
  if (requiresReformatting(operation, context)) {
    const outputFormat = selectFormat(operation, context, configs);
    if (outputFormat) {
      services = selectServicesForFormat(outputFormat, configs);
    }
  } else {
    services = configs;
  }

  if (services.length === 0) {
    throw new UnsupportedOperation(operation, context, requestedOperations, requestedFormats);
  }
  return services;
}

/**
 * Returns any services that support spatial subsetting from the list of configs if the operation
 * requires spatial subsetting.
 * @param operation - The operation to perform.
 * @param context - Additional context that's not part of the operation, but influences the
 *     choice regarding the service to use
 * @param configs - All service configurations that have matched up to this call
 * @param requestedOperations - Operations that have been considered in filtering out services up to
 *     this call
 * @returns Any service configurations that could still support the request
 */
function filterSpatialSubsettingMatches(
  operation: DataOperation,
  context: RequestContext,
  configs: ServiceConfig<unknown>[],
  requestedOperations: string[],
): ServiceConfig<unknown>[] {
  let services = configs;
  if (requiresSpatialSubsetting(operation)) {
    requestedOperations.push('spatial subsetting');
    services = supportsSpatialSubsetting(configs);
  }

  if (services.length === 0) {
    throw new UnsupportedOperation(operation, context, requestedOperations);
  }
  return services;
}

/**
 * Returns any services that support reprojection from the list of configs if the operation
 * requires reprojection.
 * @param operation - The operation to perform.
 * @param context - Additional context that's not part of the operation, but influences the
 *     choice regarding the service to use
 * @param configs - All service configurations that have matched up to this call
 * @param requestedOperations - Operations that have been considered in filtering out services up to
 *     this call
 * @returns Any service configurations that could still support the request
 */
function filterReprojectionMatches(
  operation: DataOperation,
  context: RequestContext,
  configs: ServiceConfig<unknown>[],
  requestedOperations: string[],
): ServiceConfig<unknown>[] {
  let services = configs;
  if (requiresReprojection(operation)) {
    requestedOperations.push('reprojection');
    services = supportsReprojection(configs);
  }

  if (services.length === 0) {
    throw new UnsupportedOperation(operation, context, requestedOperations);
  }
  return services;
}

/**
 * Returns any services that support shapefile subsetting from the list of configs if the operation
 * requires shapefile subsetting.
 * @param operation - The operation to perform.
 * @param context - Additional context that's not part of the operation, but influences the
 *     choice regarding the service to use
 * @param configs - All service configurations that have matched up to this call
 * @param requestedOperations - Operations that have been considered in filtering out services up to
 *     this call
 * @returns Any service configurations that could still support the request
 */
function filterShapefileSubsettingMatches(
  operation: DataOperation,
  context: RequestContext,
  configs: ServiceConfig<unknown>[],
  requestedOperations: string[],
): ServiceConfig<unknown>[] {
  let services = configs;
  if (requiresShapefileSubsetting(operation)) {
    requestedOperations.push('shapefile subsetting');
    services = supportsShapefileSubsetting(configs);
  }

  if (services.length === 0) {
    throw new UnsupportedOperation(operation, context, requestedOperations);
  }
  return services;
}

/**
 * Returns any services that support temporal subsetting from the list of configs if the
 * operation requires temporal subsetting.
 * @param operation - The operation to perform.
 * @param context - Additional context that's not part of the operation, but influences the
 *     choice regarding the service to use
 * @param configs - All service configurations that have matched up to this call
 * @param requestedOperations - Operations that have been considered in filtering out services up to
 *     this call
 * @returns Any service configurations that could still support the request
 */
function filterTemporalSubsettingMatches(
  operation: DataOperation,
  context: RequestContext,
  configs: ServiceConfig<unknown>[],
  requestedOperations: string[],
): ServiceConfig<unknown>[] {
  let services = configs;
  if (requiresTemporalSubsetting(operation)) {
    requestedOperations.push('temporal subsetting');
    services = supportsTemporalSubsetting(configs);
  }

  if (services.length === 0) {
    throw new UnsupportedOperation(operation, context, requestedOperations);
  }
  return services;
}

/**
 * Returns any services that support dimension extension from the list of configs if the
 * operation requires dimension extension.
 * @param operation - The operation to perform.
 * @param context - Additional context that's not part of the operation, but influences the
 *     choice regarding the service to use
 * @param configs - All service configurations that have matched up to this call
 * @param requestedOperations - Operations that have been considered in filtering out services up to
 *     this call
 * @returns Any service configurations that could still support the request
 */
function filterExtendMatches(
  operation: DataOperation,
  context: RequestContext,
  configs: ServiceConfig<unknown>[],
  requestedOperations: string[],
): ServiceConfig<unknown>[] {
  let services = configs;
  if (requiresExtend(operation)) {
    requestedOperations.push('extend');
    services = supportsExtend(configs);
  }

  if (services.length === 0) {
    throw new UnsupportedOperation(operation, context, requestedOperations);
  }
  return services;
}

/**
 * Returns any services that support arbitrary dimension subsetting from the list of configs
 * if the operation requires dimension subsetting.
 * @param operation - The operation to perform.
 * @param context - Additional context that's not part of the operation, but influences the
 *     choice regarding the service to use
 * @param configs - All service configurations that have matched up to this call
 * @param requestedOperations - Operations that have been considered in filtering out services up to
 *     this call
 * @returns Any service configurations that could still support the request
 */
function filterDimensionSubsettingMatches(
  operation: DataOperation,
  context: RequestContext,
  configs: ServiceConfig<unknown>[],
  requestedOperations: string[],
): ServiceConfig<unknown>[] {
  let services = configs;
  if (requiresDimensionSubsetting(operation)) {
    requestedOperations.push('dimension subsetting');
    services = supportsDimensionSubsetting(configs);
  }

  if (services.length === 0) {
    throw new UnsupportedOperation(operation, context, requestedOperations);
  }
  return services;
}

/**
 * Returns any services that support time averaging from the list of configs
 * if the operation requires time averaging.
 * @param operation - The operation to perform.
 * @param context - Additional context that's not part of the operation, but influences the
 *     choice regarding the service to use
 * @param configs - All service configurations that have matched up to this call
 * @param requestedOperations - Operations that have been considered in filtering out services up to
 *     this call
 * @returns Any service configurations that could still support the request
 */
function filterTimeAveragingMatches(
  operation: DataOperation,
  context: RequestContext,
  configs: ServiceConfig<unknown>[],
  requestedOperations: string[],
): ServiceConfig<unknown>[] {
  let services = configs;
  if (requiresTimeAveraging(operation)) {
    requestedOperations.push('time averaging');
    services = supportsTimeAveraging(configs);
  }

  if (services.length === 0) {
    throw new UnsupportedOperation(operation, context, requestedOperations);
  }
  return services;
}

/**
 * Returns any services that support area averaging from the list of configs
 * if the operation requires area averaging.
 * @param operation - The operation to perform.
 * @param context - Additional context that's not part of the operation, but influences the
 *     choice regarding the service to use
 * @param configs - All service configurations that have matched up to this call
 * @param requestedOperations - Operations that have been considered in filtering out services up to
 *     this call
 * @returns Any service configurations that could still support the request
 */
function filterAreaAveragingMatches(
  operation: DataOperation,
  context: RequestContext,
  configs: ServiceConfig<unknown>[],
  requestedOperations: string[],
): ServiceConfig<unknown>[] {
  let services = configs;
  if (requiresAreaAveraging(operation)) {
    requestedOperations.push('area averaging');
    services = supportsAreaAveraging(configs);
  }

  if (services.length === 0) {
    throw new UnsupportedOperation(operation, context, requestedOperations);
  }
  return services;
}

/**
 * Returns any services that are not ruled out because required operations for the
 * service were not requested by the user.
 * @param operation - The operation to perform.
 * @param context - Additional context that's not part of the operation, but influences the
 *     choice regarding the service to use
 * @param configs - All service configurations that have matched up to this call
 * @param requestedOperations - Operations that have been considered in filtering out services up to
 *     this call
 * @returns Any service configurations that could still support the request
 */
function filterServiceRequirementMatches(
  operation: DataOperation,
  context: RequestContext,
  configs: ServiceConfig<unknown>[],
  requestedOperations: string[],
): ServiceConfig<unknown>[] {
  const services = hasAllRequiredOperations(operation, context, configs);

  if (services.length === 0) {
    throw new UnsupportedOperation(
      operation, context, requestedOperations, getRequestedFormats(operation, context),
    );
  }
  return services;
}

type FilterFunction = (
  // The operation to perform
  operation: DataOperation,
  // Request specific context that is not part of the operation model
  context: RequestContext,
  // All service configurations that have matched so far.
  configs: ServiceConfig<unknown>[],
  // Operations requested to be performed. Used for messages when no services could be
  // found to fulfill the request.
  requestedOperations: string[])
=> ServiceConfig<unknown>[];

// List of filter functions to call to identify the services that can support an operation.
// The functions will be chained in the specified order passing in the list of services
// that would work for each into the next filter function in the chain.
// All filter functions use the FilterFunction type signature.
const allFilterFns = [
  filterCollectionMatches,
  filterConcatenationMatches,
  filterVariableSubsettingMatches,
  filterSpatialSubsettingMatches,
  filterTemporalSubsettingMatches,
  filterDimensionSubsettingMatches,
  filterReprojectionMatches,
  filterExtendMatches,
  filterAreaAveragingMatches,
  filterTimeAveragingMatches,
  filterShapefileSubsettingMatches,
  filterServiceRequirementMatches,
  // This filter must be last because it chooses a format based on the accepted MimeTypes and
  // the remaining services that could support the operation. If it ran earlier we could
  // potentially eliminate services that a different accepted MimeType would have allowed. We
  // should re-evaluate when we implement chaining to see if this approach continues to make sense.
  filterOutputFormatMatches,
];

// In some cases we want to do as much as we can for a request rather than rejecting it
// because not all of the requested services could be applied. This list of functions omits
// filter functions that are considered optional for matching.
const requiredFilterFns = [
  filterCollectionMatches,
  filterConcatenationMatches,
  filterVariableSubsettingMatches,
  filterDimensionSubsettingMatches,
  filterReprojectionMatches,
  filterExtendMatches,
  filterAreaAveragingMatches,
  filterTimeAveragingMatches,
  filterServiceRequirementMatches,
  // See caveat above in allFilterFns about why this filter must be applied last
  filterOutputFormatMatches,
];

const bestEffortMessage = 'Data in output files may extend outside the spatial and temporal bounds you requested.';

/**
 * Returns true if the collectionId has available backends
 *
 * @param collection - The CMR collection to check
 * @returns true if the collection has available backends, false otherwise
 */
export function isCollectionSupported(collection: CmrCollection): boolean {
  const allServiceConfigs = addCollectionsToServicesByAssociation([collection]);
  return allServiceConfigs.some((sc) => sc.collections.map((c) => c.id).includes(collection.id));
}

/**
 * Returns the service configuration to use for the given data operation and request context
 * by using the provided filter functions.
 * @param operation - The operation to perform. Note that this function may mutate the operation.
 * @param context - Additional context that's not part of the operation, but influences the
 *     choice regarding the service to use
 * @param configs - The configuration to use for finding the operation, with all variables
 *     resolved (default: the contents of services.yml)
 * @param filterFns - The list of filter functions to execute to filter matching services
 * @returns the service configuration to use
 */
function filterServiceConfigs(
  operation: DataOperation,
  context: RequestContext,
  configs: ServiceConfig<unknown>[],
  filterFns: FilterFunction[],
): ServiceConfig<unknown> {
  let matches = configs;
  const requestedOperations = [];
  for (const filterFn of filterFns) {
    matches = filterFn(operation, context, matches, requestedOperations);
  }
  const outputFormat = selectFormat(operation, context, matches);
  if (outputFormat) {
    operation.outputFormat = outputFormat;
    matches = selectServicesForFormat(outputFormat, matches);
  }
  const serviceConfig = matches[0];

  return serviceConfig;
}

/**
 * Whether the operation should be strictly matched against the service capabilities.
 * For example if the request contains spatial subsetting and reformatting it is
 * optional for the spatial subsetting to be performed but required for the reformatting.
 *
 * @param operation - The operation to perform.
 * @param context - Additional context that's not part of the operation, but influences the
 *     choice regarding the service to use
 * @returns true if the operation needs to have all capabilities strictly matched
 *     and false otherwise
 */
function requiresStrictCapabilitiesMatching(
  operation: DataOperation,
): boolean {
  const wantsSpatialSubsetting = requiresSpatialSubsetting(operation)
    || requiresShapefileSubsetting(operation);
  const wantsTemporalSubsetting = requiresTemporalSubsetting(operation);

  if (!wantsSpatialSubsetting && !wantsTemporalSubsetting) {
    // Request is not asking for any of the potential operations that we can ignore
    // in best effort matching, so we can make matching strict
    return true;
  }

  return false;
}

/**
 * Returns the service configuration to use for the given data operation and request context
 * @param operation - The operation to perform. Note that this function may mutate the operation.
 * @param context - Additional context that's not part of the operation, but influences the
 *     choice regarding the service to use
 * @param configs - The configuration to use for finding the operation, with all variables
 *     resolved (default: the contents of config/services.yml)
 * @returns the service configuration to use
 */
export function chooseServiceConfig(
  operation: DataOperation,
  context: RequestContext,
  configs: ServiceConfig<unknown>[] = serviceConfigs,
): ServiceConfig<unknown> {
  let serviceConfig;
  try {
    context.eliminatedServices = [];
    serviceConfig = filterServiceConfigs(operation, context, configs, allFilterFns);
  } catch (e) {
    if (e instanceof UnsupportedOperation) {
      if (!requiresStrictCapabilitiesMatching(operation)) {
        // if we couldn't find a matching service, make a best effort to find a service that
        // can do part of what the operation requested
        context.eliminatedServices = [];
        serviceConfig = filterServiceConfigs(operation, context, configs, requiredFilterFns);
        serviceConfig = _.cloneDeep(serviceConfig);
        serviceConfig.message = bestEffortMessage;
      } else {
        throw e;
      }
    } else {
      throw e;
    }
  }

  return serviceConfig;
}

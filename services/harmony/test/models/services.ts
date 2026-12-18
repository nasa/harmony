import { expect } from 'chai';
import _ from 'lodash';
import { beforeEach, describe, it } from 'mocha';
import { stub } from 'sinon';

import DataOperation, { CURRENT_SCHEMA_VERSION, DataSource } from '../../app/models/data-operation';
import RequestContext from '../../app/models/request-context';
import { buildService, chooseServiceConfig, UnsupportedOperation } from '../../app/models/services';
import {
  getMaxSynchronousGranules, ServiceConfig, ServiceStep, stepMustWaitForPriorStepCompletion,
  stepRequired,
} from '../../app/models/services/base-service';
import TurboService from '../../app/models/services/turbo-service';
import env from '../../app/util/env';
import { HarmonyVariable } from '../../app/util/variables';
import { buildOperation } from '../helpers/data-operation';
import { hookRangesetRequest } from '../helpers/ogc-api-coverages';
import hookServersStartStop from '../helpers/servers';
import StubService from '../helpers/stub-service';

const defaultCollection = 'C123-TEST';
const defaultContext = new RequestContext('default');
defaultContext.collectionIds = [defaultCollection];

describe('stepMustWaitForPriorStepCompletion', function () {
  describe('when always_wait_for_prior_step is true', function () {
    const step: ServiceStep = { operations: [], always_wait_for_prior_step: true };
    it('returns true regardless of the supported operations or user request', function () {
      const operation = buildOperation('foo');
      expect(stepMustWaitForPriorStepCompletion(step, operation)).to.be.true;
    });
  });

  describe('when always_wait_for_prior_step is false', function () {
    describe('when a service performs concatenation', function () {
      const step: ServiceStep = { operations: ['concatenate'] };
      describe('and the request asks for concatenation', function () {
        const operation = buildOperation('foo');
        operation.shouldConcatenate = true;
        it('returns true', function () {
          expect(stepMustWaitForPriorStepCompletion(step, operation)).to.be.true;
        });
      });
      describe('and the request does not ask for concatenation', function () {
        const operation = buildOperation('foo');
        operation.shouldConcatenate = false;
        it('returns false', function () {
          expect(stepMustWaitForPriorStepCompletion(step, operation)).to.be.false;
        });
      });
    });

    describe('when a service does not perform concatenation', function () {
      const step: ServiceStep = { operations: ['extend'] };
      it('returns false', function () {
        const operation = buildOperation('foo');
        expect(stepMustWaitForPriorStepCompletion(step, operation)).to.be.false;
      });
    });

    describe('when a service has no operations', function () {
      const step: ServiceStep = { operations: [] };
      it('returns false', function () {
        const operation = buildOperation('foo');
        expect(stepMustWaitForPriorStepCompletion(step, operation)).to.be.false;
      });
    });

    describe('when a service has multiple operations including concatenation', function () {
      const step: ServiceStep = { operations: ['extend', 'concatenate', 'subset'] };
      describe('and the request asks for concatenation', function () {
        const operation = buildOperation('foo');
        operation.shouldConcatenate = true;
        it('returns true', function () {
          expect(stepMustWaitForPriorStepCompletion(step, operation)).to.be.true;
        });
      });
      describe('and the request does not ask for concatenation', function () {
        const operation = buildOperation('foo');
        operation.shouldConcatenate = false;
        it('returns false', function () {
          expect(stepMustWaitForPriorStepCompletion(step, operation)).to.be.false;
        });
      });
    });
  });
});

describe('stepRequired', function () {
  describe('when the step has conditional dimension subset capability', function () {
    const step: ServiceStep = {
      operations: ['dimensionSubset'],
      conditional: {
        exists: ['dimensionSubset'],
      },
    };

    describe('and the user requests dimension subsetting', function () {
      const operation = buildOperation('foo');
      operation.model.subset.dimensions = [{ name: 'foo' }];
      it('includes the step', function () {
        expect(stepRequired(step, operation)).to.be.true;
      });
    });

    describe('and the user does not request dimension subsetting', function () {
      const operation = buildOperation('foo');
      it('does not include the step', function () {
        expect(stepRequired(step, operation)).to.be.false;
      });
    });
  });

  describe('when the step has conditional variable subset capability', function () {
    const step: ServiceStep = {
      operations: ['variableSubset'],
      conditional: {
        exists: ['variableSubset'],
      },
    };

    describe('and the user requests variable subsetting', function () {
      const variable: HarmonyVariable = {
        id: 'foo',
        name: 'bar',
        fullPath: 'foobar',
      };
      const dataSource: DataSource = {
        collection: '',
        shortName: '',
        versionId: '',
        coordinateVariables: [],
        variables: [variable],
        visualizations: [],
        granules: [],
      };
      const operation = buildOperation('foo');
      operation.sources = [dataSource];
      it('includes the step', function () {
        expect(stepRequired(step, operation)).to.be.true;
      });
    });

    describe('and the user does not request variable subsetting', function () {
      const operation = buildOperation('foo');
      it('does not include the step', function () {
        expect(stepRequired(step, operation)).to.be.false;
      });
    });
  });

  describe('when the step has conditional temporal subset capability', function () {
    const step: ServiceStep = {
      operations: ['temporalSubset'],
      conditional: {
        exists: ['temporalSubset'],
      },
    };

    describe('and the user requests temporal subsetting', function () {
      const operation = buildOperation('foo');
      operation.temporal = { start: '20010101' };
      it('includes the step', function () {
        expect(stepRequired(step, operation)).to.be.true;
      });
    });

    describe('and the user does not request temporal subsetting', function () {
      const operation = buildOperation('foo');
      it('does not include the step', function () {
        expect(stepRequired(step, operation)).to.be.false;
      });
    });
  });

  describe('when the step has conditional shapefileSubset capability', function () {
    const step: ServiceStep = {
      operations: ['shapefileSubset'],
      conditional: {
        exists: ['shapefileSubset'],
      },
    };

    describe('and the user requests shapefile subsetting', function () {
      const operation = buildOperation('foo');
      operation.geojson = 'foo';
      it('includes the step', function () {
        expect(stepRequired(step, operation)).to.be.true;
      });
    });

    describe('and the user does not request shapefile subsetting', function () {
      const operation = buildOperation('foo');
      it('does not include the step', function () {
        expect(stepRequired(step, operation)).to.be.false;
      });
    });
  });

  describe('when the step has conditional extend capability', function () {
    const step: ServiceStep = {
      operations: ['extend'],
      conditional: {
        exists: ['extend'],
      },
    };

    describe('and the user requests extend', function () {
      const operation = buildOperation('foo');
      operation.extendDimensions = ['x'];
      it('includes the step', function () {
        expect(stepRequired(step, operation)).to.be.true;
      });
    });

    describe('and the user does not request extend', function () {
      const operation = buildOperation('foo');
      it('does not include the step', function () {
        expect(stepRequired(step, operation)).to.be.false;
      });
    });
  });

  describe('when the step has conditional concatenate capability', function () {
    const step: ServiceStep = {
      operations: ['concatenate'],
      conditional: {
        exists: ['concatenate'],
      },
    };

    describe('and the user requests concatenation', function () {
      const operation = buildOperation('foo');
      operation.shouldConcatenate = true;
      it('includes the step', function () {
        expect(stepRequired(step, operation)).to.be.true;
      });
    });

    describe('and the user does not request concatenation', function () {
      const operation = buildOperation('foo');
      it('does not include the step', function () {
        expect(stepRequired(step, operation)).to.be.false;
      });
    });
  });

  // special case
  describe('when the step has conditional extend and concatenate capability', function () {
    const step: ServiceStep = {
      operations: ['extend'],
      conditional: {
        exists: ['extend', 'concatenate'],
      },
    };

    describe('and the user requests extend', function () {
      const operation = buildOperation('foo');
      operation.extendDimensions = ['x'];
      it('includes the step', function () {
        expect(stepRequired(step, operation)).to.be.true;
      });
    });

    describe('and the user does not request extend', function () {
      const operation = buildOperation('foo');
      it('does not include the step', function () {
        expect(stepRequired(step, operation)).to.be.false;
      });
    });
  });

  describe('when the step has conditional reproject capability', function () {
    const step: ServiceStep = {
      operations: ['reproject'],
      conditional: {
        exists: ['reproject'],
      },
    };

    describe('and the user requests reprojection', function () {
      const operation = buildOperation('foo');
      operation.crs = 'EPSG123';
      it('includes the step', function () {
        expect(stepRequired(step, operation)).to.be.true;
      });
    });

    describe('and the user does not request reprojection', function () {
      const operation = buildOperation('foo');
      it('does not include the step', function () {
        expect(stepRequired(step, operation)).to.be.false;
      });
    });
  });

  describe('when the step has conditional reformat capability', function () {
    const step: ServiceStep = {
      operations: ['reformat'],
      conditional: {
        format: ['csv'],
      },
    };

    describe('and the user requests the output format', function () {
      const operation = buildOperation('foo');
      operation.outputFormat = 'csv';
      it('includes the step', function () {
        expect(stepRequired(step, operation)).to.be.true;
      });
    });

    describe('and the user does not request the output format', function () {
      const operation = buildOperation('foo');
      it('does not include the step', function () {
        expect(stepRequired(step, operation)).to.be.false;
      });
    });
  });
});

describe('services.chooseServiceConfig with format requirements', function () {
  const zarr = 'application/x-zarr';
  const netcdf = 'application/netcdf';
  const zarrService = {
    name: 'zarr-only-when-requested-service',
    type: { name: 'turbo' },
    collections: [{ id: defaultCollection }],
    capabilities: {
      output_formats: [zarr],
      subsetting: { variable: true },
    },
    requirements: [{ format: [zarr] }],
  };
  const netcdfService = {
    name: 'netcdf-service',
    type: { name: 'turbo' },
    collections: [{ id: defaultCollection }],
    capabilities: {
      output_formats: [netcdf],
      subsetting: { variable: true },
    },
  };

  /**
   * Returns a request context for the default collection
   * @param requestedMimeTypes - the mime-types from the accept header, if any
   * @returns the request context
   */
  function buildContext(requestedMimeTypes?: string[]): RequestContext {
    const context = new RequestContext('format-requirements');
    context.collectionIds = [defaultCollection];
    context.requestedMimeTypes = requestedMimeTypes;
    context.requestedVariables = ['var1'];
    return context;
  }

  beforeEach(function () {
    this.operation = new DataOperation();
    this.operation.addSource(defaultCollection, 'harmony_example', '1');
    this.config = [zarrService, netcdfService];
  });

  describe('when the user does not request a format', function () {
    it('does not match the service with the format requirement', function () {
      const serviceConfig = chooseServiceConfig(this.operation, buildContext(), this.config);
      expect(serviceConfig.name).to.equal('netcdf-service');
    });

    describe('and no other service can fulfill the request', function () {
      it('throws an exception explaining the format requirement', function () {
        expect(() => chooseServiceConfig(this.operation, buildContext(), [zarrService]))
          .to.throw(UnsupportedOperation, `the requested combination of operations: variable subsetting on ${defaultCollection} is unsupported. The following services may have matched if additional operations were requested: zarr-only-when-requested-service requires reformatting to ${zarr}.`);
      });
    });
  });

  describe('when the user requests the required format with the format parameter', function () {
    it('matches the service with the format requirement', function () {
      this.operation.outputFormat = zarr;
      const serviceConfig = chooseServiceConfig(this.operation, buildContext(), this.config);
      expect(serviceConfig.name).to.equal('zarr-only-when-requested-service');
    });
  });

  describe('when the user requests a format other than the required format', function () {
    it('does not match the service with the format requirement', function () {
      this.operation.outputFormat = netcdf;
      const serviceConfig = chooseServiceConfig(this.operation, buildContext(), this.config);
      expect(serviceConfig.name).to.equal('netcdf-service');
    });

    describe('and no other service can fulfill the request', function () {
      it('throws an exception that includes the requested format', function () {
        this.operation.outputFormat = netcdf;
        expect(() => chooseServiceConfig(this.operation, buildContext(), [zarrService]))
          .to.throw(UnsupportedOperation, `the requested combination of operations: variable subsetting and reformatting to ${netcdf} on ${defaultCollection} is unsupported. The following services may have matched if additional operations were requested: zarr-only-when-requested-service requires reformatting to ${zarr}.`);
      });

      it('describes the error in terms of the format when no other operations are requested', function () {
        this.operation.outputFormat = netcdf;
        const context = buildContext();
        context.requestedVariables = [];
        expect(() => chooseServiceConfig(this.operation, context, [zarrService]))
          .to.throw(UnsupportedOperation, `the requested output format ${netcdf} is not supported for ${defaultCollection}. The following services may have matched if additional operations were requested: zarr-only-when-requested-service requires reformatting to ${zarr}.`);
      });
    });
  });

  describe('when the user requests the required format with the accept header', function () {
    it('matches the service with the format requirement and uses the required format', function () {
      const serviceConfig = chooseServiceConfig(this.operation, buildContext([zarr]), this.config);
      expect(serviceConfig.name).to.equal('zarr-only-when-requested-service');
      expect(this.operation.outputFormat).to.equal(zarr);
    });
  });

  describe('when the accept header only contains wildcards', function () {
    for (const mimeType of ['*/*', 'application/*']) {
      it(`does not treat ${mimeType} as requesting the required format`, function () {
        const serviceConfig = chooseServiceConfig(this.operation, buildContext([mimeType]), this.config);
        expect(serviceConfig.name).to.equal('netcdf-service');
        expect(this.operation.outputFormat).to.equal(netcdf);
      });
    }
  });

  describe('when the accept header is present but allows no formats', function () {
    it('rejects the request instead of choosing a default service', function () {
      expect(() => chooseServiceConfig(this.operation, buildContext([]), this.config))
        .to.throw(UnsupportedOperation, `the Accept header does not allow any output format for ${defaultCollection}`);
    });

    it('rejects the request when best effort matching would otherwise apply', function () {
      this.operation.boundingRectangle = [0, 0, 10, 10];
      expect(() => chooseServiceConfig(this.operation, buildContext([]), this.config))
        .to.throw(UnsupportedOperation, `the Accept header does not allow any output format for ${defaultCollection}`);
    });
  });

  describe('when the accept header prefers a different format over the required format', function () {
    it('uses the other service for the preferred format', function () {
      const serviceConfig = chooseServiceConfig(this.operation, buildContext([netcdf, zarr]), this.config);
      expect(serviceConfig.name).to.equal('netcdf-service');
      expect(this.operation.outputFormat).to.equal(netcdf);
    });

    describe('and only the service with the format requirement is available', function () {
      it('matches the service using the required format rather than the preferred one', function () {
        const serviceConfig = chooseServiceConfig(this.operation, buildContext([netcdf, zarr]), [zarrService]);
        expect(serviceConfig.name).to.equal('zarr-only-when-requested-service');
        expect(this.operation.outputFormat).to.equal(zarr);
      });
    });
  });

  describe('when the service has format requirements with no format in common', function () {
    const service: ServiceConfig<unknown> = {
      ...zarrService,
      capabilities: { ...zarrService.capabilities, output_formats: [netcdf, zarr] },
      requirements: [{ format: [zarr] }, { format: [netcdf] }],
    };

    it('does not match the service even when the user requests every format', function () {
      const context = buildContext([zarr, netcdf, '*/*']);
      expect(() => chooseServiceConfig(this.operation, context, [service]))
        .to.throw(UnsupportedOperation, 'zarr-only-when-requested-service requires reformatting to');
    });
  });

  describe('when the service has both exists and format requirements', function () {
    const service: ServiceConfig<unknown> = {
      ...zarrService,
      requirements: [{ exists: ['temporalSubset'] }, { format: [zarr] }],
    };

    it('does not match when only the format requirement is met', function () {
      this.operation.outputFormat = zarr;
      expect(() => chooseServiceConfig(this.operation, buildContext(), [service]))
        .to.throw(UnsupportedOperation, 'zarr-only-when-requested-service requires temporalSubset');
    });

    it('matches when both requirements are met', function () {
      this.operation.outputFormat = zarr;
      this.operation.temporal = ['2022-01-05T01:00:00Z', '2023-01-05T01:00:00Z'];
      const serviceConfig = chooseServiceConfig(this.operation, buildContext(), [service]);
      expect(serviceConfig.name).to.equal('zarr-only-when-requested-service');
    });
  });
});

describe('services.chooseServiceConfig and services.buildService', function () {
  describe("when the operation's collection is configured for several services", function () {
    beforeEach(function () {
      const collectionId = defaultCollection;
      const shortName = 'harmony_example';
      const versionId = '1';
      const operation = new DataOperation();
      operation.addSource(collectionId, shortName, versionId);
      this.operation = operation;
      this.config = [
        {
          name: 'should-never-be-picked',
          type: { name: 'turbo' },
          collections: [{ id: collectionId }],
          capabilities: {
            output_formats: ['none'],
          },
        },
        {
          name: 'tiff-png-bbox-service',
          type: { name: 'http' },
          collections: [{ id: collectionId }],
          capabilities: {
            output_formats: ['image/tiff', 'image/png'],
            subsetting: {
              bbox: true,
            },
          },
        },
        {
          name: 'tiff-png-reprojection-service',
          type: { name: 'turbo' },
          collections: [{ id: collectionId }],
          capabilities: {
            output_formats: ['image/tiff', 'image/png'],
            reprojection: true,
          },
        },
        {
          name: 'dimension-service',
          type: { name: 'turbo' },
          collections: [{ id: collectionId }],
          capabilities: {
            subsetting: {
              dimension: true,
            },
          },
        },
        {
          name: 'shapefile-tiff-netcdf-service',
          type: { name: 'turbo' },
          collections: [{ id: collectionId }],
          capabilities: {
            output_formats: ['image/tiff', 'application/netcdf'],
            subsetting: {
              shape: true,
            },
          },
        },
        {
          name: 'temporal-netcdf-service',
          type: { name: 'turbo' },
          collections: [{ id: collectionId }],
          capabilities: {
            output_formats: ['application/netcdf'],
            subsetting: {
              temporal: true,
            },
          },
        },
        {
          name: 'netcdf-service',
          type: { name: 'turbo' },
          collections: [{ id: collectionId }],
          capabilities: {
            output_formats: ['application/netcdf'],
            concatenation: true,
            subsetting: {
              temporal: false,
            },
          },
        },
        {
          name: 'extend-service',
          type: { name: 'turbo' },
          collections: [{ id: collectionId }],
          capabilities: {
            extend: true,
            output_formats: ['application/netcdf'],
            concatenation: true,
            subsetting: {
              temporal: false,
            },
          },
        },
        {
          name: 'time-averaging-service',
          type: { name: 'turbo' },
          collections: [{ id: collectionId }],
          capabilities: {
            averaging: {
              time: true,
            },
            subsetting: {
              variable: true,
            },
            output_formats: ['application/netcdf'],
          },
          requirements: [
            { exists: ['timeAverage'] },
            { exists: ['variableSubset'] },
          ],
        },
        {
          name: 'area-averaging-service',
          type: { name: 'turbo' },
          collections: [{ id: collectionId }],
          capabilities: {
            averaging: {
              area: true,
            },
            output_formats: ['application/netcdf'],
          },
        },
      ];
    });

    describe('and both can produce the requested output type', function () {
      beforeEach(function () {
        this.operation.outputFormat = 'image/tiff';
      });

      it('returns the first service with tiff support for the collection', function () {
        const serviceConfig = chooseServiceConfig(this.operation, defaultContext, this.config);
        expect(serviceConfig.name).to.equal('tiff-png-bbox-service');
      });

      it('uses the correct service class when building the service', function () {
        const serviceConfig = chooseServiceConfig(this.operation, defaultContext, this.config);
        const service = buildService(serviceConfig, this.operation);
        expect(service.constructor.name).to.equal('HttpService');
      });
    });

    describe('and only the second can produce the requested output type', function () {
      beforeEach(function () {
        this.operation.outputFormat = 'image/png';
      });

      it('returns the first service with png support for the collection', function () {
        const serviceConfig = chooseServiceConfig(this.operation, defaultContext, this.config);
        expect(serviceConfig.name).to.equal('tiff-png-bbox-service');
      });

      it('uses the correct service class when building the service', function () {
        const serviceConfig = chooseServiceConfig(this.operation, defaultContext, this.config);
        const service = buildService(serviceConfig, this.operation);
        expect(service.constructor.name).to.equal('HttpService');
      });
    });

    describe('and neither can produce the requested output type', function () {
      beforeEach(function () {
        this.operation.outputFormat = 'image/gif';
      });

      it('throws an exception', function () {
        expect(() => chooseServiceConfig(this.operation, defaultContext, this.config))
          .to.throw(UnsupportedOperation, 'the requested output format image/gif is not supported for C123-TEST');
      });
    });

    describe('and the request needs spatial subsetting', function () {
      beforeEach(function () {
        this.operation.boundingRectangle = [0, 0, 10, 10];
      });

      it('chooses the service that supports spatial subsetting', function () {
        const serviceConfig = chooseServiceConfig(this.operation, defaultContext, this.config);
        expect(serviceConfig.name).to.equal('tiff-png-bbox-service');
      });
    });

    describe('and the request needs dimension extension', function () {
      beforeEach(function () {
        this.operation.extendDimensions = ['lat', 'lon'];
      });

      it('chooses the service that supports dimension extension', function () {
        const serviceConfig = chooseServiceConfig(this.operation, defaultContext, this.config);
        expect(serviceConfig.name).to.equal('extend-service');
      });
    });

    describe('and the request needs area averaging', function () {
      beforeEach(function () {
        this.operation.average = 'area';
      });

      it('chooses the service that supports area averaging', function () {
        const serviceConfig = chooseServiceConfig(this.operation, defaultContext, this.config);
        expect(serviceConfig.name).to.equal('area-averaging-service');
      });
    });

    describe('and the request needs time averaging, but does not request variable subsetting which is required', function () {
      beforeEach(function () {
        this.operation.average = 'time';
      });

      it('throws an exception', function () {
        expect(() => chooseServiceConfig(this.operation, defaultContext, this.config))
          .to.throw(UnsupportedOperation, 'the requested combination of operations: time averaging on C123-TEST is unsupported. The following services may have matched if additional operations were requested: time-averaging-service requires variableSubset.');
      });
    });

    describe('and the request needs time averaging, and does provide a variable to subset', function () {
      const context = structuredClone(defaultContext) as RequestContext;
      context.requestedVariables = ['var1'];
      beforeEach(function () {
        this.operation.average = 'time';
      });

      it('chooses the service that supports time averaging', function () {
        const serviceConfig = chooseServiceConfig(this.operation, context, this.config);
        expect(serviceConfig.name).to.equal('time-averaging-service');
      });
    });

    describe('and the request needs both spatial subsetting and netcdf output, but no service supports that combination', function () {
      beforeEach(function () {
        this.operation.boundingRectangle = [0, 0, 10, 10];
        this.operation.outputFormat = 'application/netcdf';
      });

      it('chooses the service that supports netcdf output, but not spatial subsetting', function () {
        const serviceConfig = chooseServiceConfig(this.operation, defaultContext, this.config);
        expect(serviceConfig.name).to.equal('shapefile-tiff-netcdf-service');
      });

      it('indicates that it could not clip based on the spatial extent', function () {
        const serviceConfig = chooseServiceConfig(this.operation, defaultContext, this.config);
        expect(serviceConfig.message).to.equal('Data in output files may extend outside the spatial and temporal bounds you requested.');
      });
    });

    describe('and the request needs temporal subsetting and netcdf-4 format', function () {
      beforeEach(function () {
        this.operation.temporal = ['2022-01-05T01:00:00Z', '2023-01-05T01:00:00Z'];
        this.operation.outputFormat = 'application/netcdf';
      });

      it('chooses the service that supports temporal subsetting and netcdf-4 format', function () {
        const serviceConfig = chooseServiceConfig(this.operation, defaultContext, this.config);
        expect(serviceConfig.name).to.equal('temporal-netcdf-service');
      });
    });

    describe('and the request needs temporal subsetting and tiff format', function () {
      beforeEach(function () {
        this.operation.temporal = ['2022-01-05T01:00:00Z', '2023-01-05T01:00:00Z'];
        this.operation.outputFormat = 'image/tiff';
      });

      it('chooses the first service that supports tiff format, but not temporal subsetting since no service can perform both', function () {
        const serviceConfig = chooseServiceConfig(this.operation, defaultContext, this.config);
        expect(serviceConfig.name).to.equal('tiff-png-bbox-service');
      });

      it('indicates that it could not clip based on the spatial extent', function () {
        const serviceConfig = chooseServiceConfig(this.operation, defaultContext, this.config);
        expect(serviceConfig.message).to.equal('Data in output files may extend outside the spatial and temporal bounds you requested.');
      });
    });

    describe('and the request needs shapefile subsetting', function () {
      beforeEach(function () {
        this.operation.geojson = 'some pretend geojson';
      });

      it('chooses the service that supports shapefile subsetting', function () {
        const serviceConfig = chooseServiceConfig(this.operation, defaultContext, this.config);
        expect(serviceConfig.name).to.equal('shapefile-tiff-netcdf-service');
      });
    });

    describe('and the request needs dimension subsetting', function () {
      beforeEach(function () {
        this.operation.dimensions = [{ name: 'XDim', min: 10, max: 150 }];
      });

      it('chooses the service that supports dimension subsetting', function () {
        const serviceConfig = chooseServiceConfig(this.operation, defaultContext, this.config);
        expect(serviceConfig.name).to.equal('dimension-service');
      });
    });

    describe('and the request needs temporal, shapefile subsetting and reprojection, but no service supports that combination', function () {
      beforeEach(function () {
        this.operation.geojson = { pretend: 'geojson' };
        this.operation.temporal = ['2022-01-05T01:00:00Z', '2023-01-05T01:00:00Z'];
        this.operation.crs = 'EPSG:4326';
      });

      it('returns the service that supports reprojection, but not temporal or shapefile subsetting', function () {
        const serviceConfig = chooseServiceConfig(this.operation, defaultContext, this.config);
        expect(serviceConfig.name).to.equal('tiff-png-reprojection-service');
      });

      it('indicates that it could not clip based on the spatial or temporal extents', function () {
        const serviceConfig = chooseServiceConfig(this.operation, defaultContext, this.config);
        expect(serviceConfig.message).to.equal('Data in output files may extend outside the spatial and temporal bounds you requested.');
      });
    });

    describe('and the request needs reprojection', function () {
      beforeEach(function () {
        this.operation.crs = 'EPSG:4326';
      });

      it('chooses the service that supports reprojection', function () {
        const serviceConfig = chooseServiceConfig(this.operation, defaultContext, this.config);
        expect(serviceConfig.name).to.equal('tiff-png-reprojection-service');
      });
    });

    describe('and the request needs both reprojection and netcdf output, but no service supports that combination', function () {
      beforeEach(function () {
        this.operation.crs = 'EPSG:4326';
        this.operation.outputFormat = 'application/netcdf';
      });

      it('throws an exception', function () {
        expect(() => chooseServiceConfig(this.operation, defaultContext, this.config))
          .to.throw(UnsupportedOperation, 'reprojection and reformatting to application/netcdf on C123-TEST is unsupported');
      });
    });

    describe('and the request needs spatial subsetting, reprojection, and netcdf output, but no service supports that combination', function () {
      beforeEach(function () {
        this.operation.crs = 'EPSG:4326';
        this.operation.outputFormat = 'application/netcdf';
        this.operation.boundingRectangle = [0, 0, 10, 10];
      });

      it('throws an exception', function () {
        expect(() => chooseServiceConfig(this.operation, defaultContext, this.config))
          .to.throw(UnsupportedOperation, 'reprojection and reformatting to application/netcdf on C123-TEST is unsupported');
      });
    });

    describe('and the request needs concatenation', function () {
      beforeEach(function () {
        this.operation.temporal = ['2022-01-05T01:00:00Z', '2023-01-05T01:00:00Z'];
        this.operation.boundingRectangle = [0, 0, 10, 10];
        this.operation.outputFormat = 'application/netcdf';
        this.operation.model.concatenate = true;
      });

      it('chooses the service that supports concatenation and netcdf-4 format', function () {
        const serviceConfig = chooseServiceConfig(this.operation, defaultContext, this.config);
        expect(serviceConfig.name).to.equal('netcdf-service');
      });
    });
  });

  describe("when the operation's collection has a single configured service", function () {
    beforeEach(function () {
      const collectionId = 'C123-TEST';
      const shortName = 'harmony_example';
      const versionId = '1';
      const operation = new DataOperation();
      operation.addSource(collectionId, shortName, versionId);
      this.operation = operation;
      this.config = [
        {
          name: 'non-matching-service',
          type: { name: 'turbo' },
          collections: [{ id: 'C456-NOMATCH' }],
        },
        {
          name: 'matching-service',
          type: { name: 'turbo' },
          collections: [{ id: collectionId }],
        },
      ];
    });

    it('returns the service configured for the collection', function () {
      const serviceConfig = chooseServiceConfig(this.operation, defaultContext, this.config);
      expect(serviceConfig.name).to.equal('matching-service');
    });

    it('uses the correct service class when building the service', function () {
      const serviceConfig = chooseServiceConfig(this.operation, defaultContext, this.config);
      const service = buildService(serviceConfig, this.operation);
      expect(service.constructor.name).to.equal('TurboService');
    });
  });

  describe('when one out of two services support variable subsetting', function () {
    const collectionId = 'C123-TEST';
    const shortName = 'harmony_example';
    const versionId = '1';
    beforeEach(function () {
      this.config = [
        {
          name: 'variable-subsetter',
          type: { name: 'turbo' },
          capabilities: {
            subsetting: { variable: true },
            output_formats: ['image/tiff'],
          },
          collections: [{ id: collectionId }],
        },
        {
          name: 'non-variable-subsetter',
          type: { name: 'turbo' },
          capabilities: {
            subsetting: { variable: false },
            output_formats: ['application/x-zarr'],
          },
          collections: [{ id: collectionId }],
        },
      ];
    });

    describe('requesting variable subsetting with an output format available on the variable subsetter service', function () {
      const operation = new DataOperation();
      operation.addSource(collectionId, shortName, versionId, [{ meta: { 'concept-id': 'V123-PROV1' }, umm: { Name: 'the-var' } }]);
      operation.outputFormat = 'image/tiff';

      it('returns the service configured for variable subsetting', function () {
        const serviceConfig = chooseServiceConfig(operation, defaultContext, this.config);
        expect(serviceConfig.name).to.equal('variable-subsetter');
      });

      it('uses the correct service class when building the service', function () {
        const serviceConfig = chooseServiceConfig(operation, defaultContext, this.config);
        const service = buildService(serviceConfig, operation);
        expect(service.constructor.name).to.equal('TurboService');
      });
    });

    describe('requesting variable subsetting with an output format that is not supported by the variable subsetting service, but is supported by other services', function () {
      const operation = new DataOperation();
      operation.addSource(collectionId, shortName, versionId, [{ meta: { 'concept-id': 'V123-PROV1' }, umm: { Name: 'the-var' } }]);
      operation.outputFormat = 'application/x-zarr';

      it('throws an exception', function () {
        expect(() => chooseServiceConfig(operation, { requestedVariables: ['the-var'], collectionIds: [defaultCollection] }, this.config))
          .to.throw(UnsupportedOperation, 'variable subsetting and reformatting to application/x-zarr on C123-TEST is unsupported');
      });
    });

    describe('requesting no variable subsetting and a format supported by the service that does not support variable subsetting', function () {
      const operation = new DataOperation();
      operation.addSource(collectionId, shortName, versionId);
      operation.outputFormat = 'application/x-zarr';
      it('returns the non-variable subsetter service that does support the format', function () {
        const serviceConfig = chooseServiceConfig(operation, defaultContext, this.config);
        expect(serviceConfig.name).to.equal('non-variable-subsetter');
      });
    });

    describe('requesting variable subsetting and a format not supported by any services', function () {
      const operation = new DataOperation();
      operation.addSource(collectionId, shortName, versionId, [{ meta: { 'concept-id': 'V123-PROV1' }, umm: { Name: 'the-var' } }]);
      operation.outputFormat = 'image/foo';

      it('throws an exception', function () {
        expect(() => chooseServiceConfig(operation, { collectionIds: [collectionId], requestedVariables: ['the-var'] }, this.config))
          .to.throw(UnsupportedOperation, 'variable subsetting and reformatting to image/foo on C123-TEST is unsupported');
      });
    });
  });

  describe("when the operation's collection is not configured for services", function () {
    beforeEach(function () {
      const collectionId = 'C123-TEST';
      const shortName = 'harmony_example';
      const versionId = '1';
      const operation = new DataOperation();
      operation.addSource(collectionId, shortName, versionId);
      this.operation = operation;
      this.config = [
        {
          name: 'non-matching-service',
          type: { name: 'turbo' },
          collections: [{ id: 'C456-NOMATCH' }],
        },
      ];
    });

    it('throws an exception', function () {
      expect(() => chooseServiceConfig(this.operation, defaultContext, this.config))
        .to.throw(UnsupportedOperation, 'no operations can be performed on C123-TEST');
    });
  });

  describe('when no services can support spatial or shapefile subsetting for the collection', function () {
    beforeEach(function () {
      const collectionId = 'C123-TEST';
      const shortName = 'harmony_example';
      const versionId = '1';
      const operation = new DataOperation();
      operation.addSource(collectionId, shortName, versionId);
      this.operation = operation;
      this.config = [
        {
          name: 'a-service',
          type: { name: 'turbo' },
          collections: [{ id: collectionId }],
        },
      ];
    });

    describe('and the request needs spatial subsetting only', function () {
      beforeEach(function () {
        this.operation.boundingRectangle = [0, 0, 10, 10];
      });

      it('returns a service with a best-effort message', function () {
        const serviceConfig = chooseServiceConfig(this.operation, defaultContext, this.config);
        expect(serviceConfig.name).to.equal('a-service');
        expect(serviceConfig.message).to.equal('Data in output files may extend outside the spatial and temporal bounds you requested.');
      });
    });

    describe('and the request needs shapefile subsetting only', function () {
      beforeEach(function () {
        this.operation.geojson = 'some pretend geojson';
      });

      it('returns a service with a best-effort message', function () {
        const serviceConfig = chooseServiceConfig(this.operation, defaultContext, this.config);
        expect(serviceConfig.name).to.equal('a-service');
        expect(serviceConfig.message).to.equal('Data in output files may extend outside the spatial and temporal bounds you requested.');
      });
    });
  });

  describe('when requesting variable-based service with one variable', function () {
    const collectionId = 'C123-TEST';
    const variableId = 'V123-TEST';
    const shortName = 'harmony_example';
    const versionId = '1';
    beforeEach(function () {
      this.config = [
        {
          name: 'variable-based-service',
          has_granule_limit: false,
          default_sync: true,
          type: { name: 'turbo' },
          capabilities: {
            subsetting: { variable: true },
            output_formats: ['text/csv'],
          },
          collections: [
            { id: collectionId, variables: [variableId] },
          ],
        },
        {
          name: 'variable-based-async-service',
          default_sync: false,
          type: { name: 'turbo' },
          capabilities: {
            output_formats: ['image/tiff'],
          },
          collections: [
            { id: collectionId, variables: [variableId] },
          ],
        },
      ];
    });

    describe('requesting service with variable subsetting', function () {
      let operation;

      it('sets to synchronous for the variable-based-service', function () {
        operation = new DataOperation();
        operation.addSource(collectionId, shortName, versionId, [{ meta: { 'concept-id': variableId }, umm: { Name: 'the-var' } }]);
        operation.outputFormat = 'text/csv';
        const service = new TurboService(this.config[0], operation);
        expect(service.isSynchronous).to.equal(true);
      });

      it('sets to asynchronous for the variable-based-async-service', function () {
        operation = new DataOperation();
        operation.addSource(collectionId, shortName, versionId, [{ meta: { 'concept-id': variableId }, umm: { Name: 'the-var' } }]);
        operation.outputFormat = 'text/csv';
        const service = new TurboService(this.config[1], operation);
        expect(service.isSynchronous).to.equal(false);
      });

      it('returns the service configured for variable-based service', function () {
        operation = new DataOperation();
        operation.addSource(collectionId, shortName, versionId, [{ meta: { 'concept-id': variableId }, umm: { Name: 'the-var' } }]);
        operation.outputFormat = 'text/csv';
        const serviceConfig = chooseServiceConfig(operation, defaultContext, this.config);
        expect(serviceConfig.name).to.equal('variable-based-service');
      });

      it('uses the correct service class when building the service', function () {
        operation = new DataOperation();
        operation.addSource(collectionId, shortName, versionId, [{ meta: { 'concept-id': variableId }, umm: { Name: 'the-var' } }]);
        operation.outputFormat = 'text/csv';
        const serviceConfig = chooseServiceConfig(operation, defaultContext, this.config);
        const service = buildService(serviceConfig, operation);
        expect(service.constructor.name).to.equal('TurboService');
      });
    });
  });

  describe('when requesting variable-based service with multiple variables', function () {
    const collectionId = 'C123-TEST';
    const variableId1 = 'V123-TEST';
    const variableId2 = 'V456-TEST';
    const shortName = 'harmony_example';
    const versionId = '1';
    beforeEach(function () {
      this.config = [
        {
          name: 'variable-based-service',
          type: { name: 'turbo' },
          capabilities: {
            subsetting: { variable: true },
            output_formats: ['text/csv'],
          },
          collections: [
            {
              id: collectionId,
              variables: [variableId1, variableId2],
            },
          ],
        },
      ];
    });

    describe('requesting service with one variable subsetting', function () {
      const operation = new DataOperation();
      operation.addSource(collectionId, shortName, versionId, [{ meta: { 'concept-id': variableId1 }, umm: { Name: 'the-var' } }]);
      operation.outputFormat = 'text/csv';

      it('returns the service configured for variable-based service', function () {
        const serviceConfig = chooseServiceConfig(operation, defaultContext, this.config);
        expect(serviceConfig.name).to.equal('variable-based-service');
      });

      it('uses the correct service class when building the service', function () {
        const serviceConfig = chooseServiceConfig(operation, defaultContext, this.config);
        const service = buildService(serviceConfig, operation);
        expect(service.constructor.name).to.equal('TurboService');
      });
    });

    describe('requesting service with two variable subsetting and both matches', function () {
      const operation = new DataOperation();
      operation.addSource(collectionId, shortName, versionId, [{ meta: { 'concept-id': variableId1 }, umm: { Name: 'the-var-1' } },
        { meta: { 'concept-id': variableId2 }, umm: { Name: 'the-var-2' } }]);
      operation.outputFormat = 'text/csv';

      it('returns the service configured for variable-based service', function () {
        const serviceConfig = chooseServiceConfig(operation, defaultContext, this.config);
        expect(serviceConfig.name).to.equal('variable-based-service');
      });

      it('uses the correct service class when building the service', function () {
        const serviceConfig = chooseServiceConfig(operation, defaultContext, this.config);
        const service = buildService(serviceConfig, operation);
        expect(service.constructor.name).to.equal('TurboService');
      });
    });
  });
});

describe('granule limits', function () {
  let stubs;
  beforeEach(() => {
    stubs = [
      stub(env, 'maxSynchronousGranules').get(() => 2),
      stub(env, 'maxGranuleLimit').get(() => 30),
    ];
  });
  afterEach(() => {
    stubs.map((s) => s.restore());
  });

  describe('when the service allows more than the granule limit for sync requests', function () {
    it('returns the system granule limit', function () {
      expect(getMaxSynchronousGranules({ maximum_sync_granules: 50 })).to.equal(30);
    });
  });

  describe('when the service allows less than the granule limit for sync requests', function () {
    it('returns the service specific sync granules limit', function () {
      expect(getMaxSynchronousGranules({ maximum_sync_granules: 25 })).to.equal(25);
    });
  });

  describe('when the service allows exactly the granule limit for sync requests', function () {
    it('returns the correct limit', function () {
      expect(getMaxSynchronousGranules({ maximum_sync_granules: 30 })).to.equal(30);
    });
  });

  describe('when the service does not configure a granule limit for sync requests', function () {
    it('returns the default sync granules limit', function () {
      expect(getMaxSynchronousGranules({})).to.equal(2);
    });
  });

  describe('when the service configures a granule limit for sync requests that is less than the default', function () {
    it('returns the service specific limit', function () {
      expect(getMaxSynchronousGranules({ maximum_sync_granules: 1 })).to.equal(1);
    });
  });

  describe('when the service configures a granule limit for sync requests to be zero', function () {
    it('returns zero for the limit', function () {
      expect(getMaxSynchronousGranules({ maximum_sync_granules: 0 })).to.equal(0);
    });
  });
});

describe('Services by association', function () {
  const conversionCollection = 'C1233800302-EEDTEST';
  const reprojectCollection = 'C1234088182-EEDTEST';
  const tiff = 'image/tiff';
  const netcdf = 'application/netcdf';
  const formatQuery = { format: 'image/tiff' };
  const reprojectQuery = { outputCrs: 'EPSG:4326' };
  const version = '1.0.0';

  hookServersStartStop();

  describe('when choosing a service', function () {
    const headers = { accept: `${netcdf}, ${tiff}` };

    describe('when a matching service is provided through a UMM-S association', function () {
      StubService.hook({ params: { redirect: 'http://example.com' } });
      hookRangesetRequest(version, conversionCollection, 'all', { headers, query: formatQuery });
      it('uses the backend service from the association', function () {
        expect(this.service.config.name).to.equal('harmony/service-example');
      });
    });

    describe('when matching services are provided directly and through associations', function () {
      StubService.hook({ params: { redirect: 'http://example.com' } });
      hookRangesetRequest(version, reprojectCollection, 'all', { headers, query: reprojectQuery });
      it('it uses the first matching service', function () {
        expect(this.service.config.name).to.equal('sds/swath-projector');
      });
    });
  });
});

describe('createWorkflowSteps', function () {
  const collectionId = 'C123-TEST';
  const shortName = 'harmony_example';
  const versionId = '1';
  const operation = buildOperation('foo');
  operation.addSource(collectionId, shortName, versionId);
  // the existence of conditional umm_c in config guarantees that ummCollections is set
  operation.ummCollections = [{
    'meta': {
      'concept-id': 'C1234-TEST',
    },
    'umm': {},
  }];
  const config = {
    name: 'shapefile-tiff-netcdf-service',
    data_operation_version: CURRENT_SCHEMA_VERSION,
    type: { name: 'turbo' },
    capabilities: {
      output_formats: ['image/tiff', 'application/netcdf'],
      subsetting: {
        shape: true,
        variable: true,
      },
    },
    steps: [{
      image: 'query cmr',
      is_sequential: true,
    }, {
      image: 'format transformer',
      operations: ['formatTransform'],
      conditional: {
        umm_c: {
          native_format: ['netcdf-4'],
        },
      },
    }, {
      image: 'temporal subsetter',
      operations: ['temporalSubset'],
      conditional: { exists: ['temporalSubset'] },
    }, {
      image: 'var and bbox subsetter',
      operations: ['variableSubset', 'spatialSubset', 'dimensionSubset'],
      conditional: { exists: ['variableSubset', 'spatialSubset', 'dimensionSubset'] },
    }, {
      image: 'shapefile subsetter',
      operations: ['shapefileSubset'],
      conditional: { exists: ['shapefileSubset'] },
    }],
  };

  describe('when an operation has only shapefile subsetting', function () {
    const shapefile_operation = _.cloneDeep(operation);
    shapefile_operation.geojson = 'interesting shape';
    const service = new StubService(config, {}, shapefile_operation);
    const steps = service.createWorkflowSteps();

    it('creates two workflow steps', function () {
      expect(steps.length).to.equal(2);
    });

    it('creates a first workflow step for query cmr', function () {
      expect(steps[0].serviceID).to.equal('query cmr');
    });

    it('creates a second and final workflow step for the shapefile subsetter', function () {
      expect(steps[1].serviceID).to.equal('shapefile subsetter');
    });

    it('uses the artifact bucket as the staging location for the first step', function () {
      const { stagingLocation } = JSON.parse(steps[0].operation);
      expect(stagingLocation).to.include('local-artifact-bucket');
    });

    it('uses the staging bucket as the staging location for the second (last) step', function () {
      const { stagingLocation } = JSON.parse(steps[1].operation);
      expect(stagingLocation).to.include('local-staging-bucket');
    });
  });

  describe('when an operation has only bbox subsetting', function () {
    const bbox_operation = _.cloneDeep(operation);
    bbox_operation.boundingRectangle = [1, 2, 3, 4];
    const service = new StubService(config, {}, bbox_operation);
    const steps = service.createWorkflowSteps();

    it('creates two workflow steps', function () {
      expect(steps.length).to.equal(2);
    });

    it('creates a first workflow step for query cmr', function () {
      expect(steps[0].serviceID).to.equal('query cmr');
    });

    it('creates a second and final workflow step for the var and bbox subsetter', function () {
      expect(steps[1].serviceID).to.equal('var and bbox subsetter');
    });

    it('uses the artifact bucket as the staging location for the first step', function () {
      const { stagingLocation } = JSON.parse(steps[0].operation);
      expect(stagingLocation).to.include('local-artifact-bucket');
    });

    it('uses the staging bucket as the staging location for the second (last) step', function () {
      const { stagingLocation } = JSON.parse(steps[1].operation);
      expect(stagingLocation).to.include('local-staging-bucket');
    });
  });

  describe('when an operation has temporal and bbox subsetting', function () {
    const temporal_and_bbox_operation = _.cloneDeep(operation);
    temporal_and_bbox_operation.boundingRectangle = [1, 2, 3, 4];
    temporal_and_bbox_operation.temporal = { start: '2022-01-03T02:04:00Z', end: '2022-01-03T02:04:00Z' };
    const service = new StubService(config, {}, temporal_and_bbox_operation);
    const steps = service.createWorkflowSteps();

    it('creates three workflow steps', function () {
      expect(steps.length).to.equal(3);
    });

    it('creates a first workflow step for query cmr', function () {
      expect(steps[0].serviceID).to.equal('query cmr');
    });

    it('creates a second workflow step for the temporal subsetter', function () {
      expect(steps[1].serviceID).to.equal('temporal subsetter');
    });

    it('creates a third and final workflow step for the var and bbox subsetter', function () {
      expect(steps[2].serviceID).to.equal('var and bbox subsetter');
    });

    it('uses the artifact bucket as the staging location for the first step', function () {
      const { stagingLocation } = JSON.parse(steps[0].operation);
      expect(stagingLocation).to.include('local-artifact-bucket');
    });

    it('uses the staging bucket as the staging location for the last step', function () {
      const { stagingLocation } = JSON.parse(steps[2].operation);
      expect(stagingLocation).to.include('local-staging-bucket');
    });
  });

  describe('when an operation has both bbox and shapefile subsetting', function () {
    const both_operation = _.cloneDeep(operation);
    both_operation.boundingRectangle = [1, 2, 3, 4];
    both_operation.geojson = 'interesting shape';
    const service = new StubService(config, {}, both_operation);
    const steps = service.createWorkflowSteps();

    it('creates three workflow steps', function () {
      expect(steps.length).to.equal(3);
    });

    it('creates a first workflow step for query cmr', function () {
      expect(steps[0].serviceID).to.equal('query cmr');
    });

    it('creates a second workflow step for the var and bbox subsetter', function () {
      expect(steps[1].serviceID).to.equal('var and bbox subsetter');
    });

    it('creates a third and final workflow step for the shapefile subsetter', function () {
      expect(steps[2].serviceID).to.equal('shapefile subsetter');
    });

    it('uses the artifact bucket as the staging location for the first step', function () {
      const { stagingLocation } = JSON.parse(steps[0].operation);
      expect(stagingLocation).to.include('local-artifact-bucket');
    });

    it('uses the artifact bucket as the staging location for the second step', function () {
      const { stagingLocation } = JSON.parse(steps[1].operation);
      expect(stagingLocation).to.include('local-artifact-bucket');
    });

    it('uses the staging bucket as the staging location for the last step', function () {
      const { stagingLocation } = JSON.parse(steps[2].operation);
      expect(stagingLocation).to.include('local-staging-bucket');
    });
  });

  describe('when an operation has a destinationUrl and optional step', function () {
    const destUrlOperation = _.cloneDeep(operation);
    destUrlOperation.boundingRectangle = [1, 2, 3, 4];
    destUrlOperation.destinationUrl = 's3://dummy/p1';
    const service = new StubService(config, {}, destUrlOperation);
    const steps = service.createWorkflowSteps();

    it('creates two workflow steps', function () {
      expect(steps.length).to.equal(2);
    });

    it('creates a first workflow step for query cmr', function () {
      expect(steps[0].serviceID).to.equal('query cmr');
    });

    it('creates a second and final workflow step for the var and bbox subsetter', function () {
      expect(steps[1].serviceID).to.equal('var and bbox subsetter');
    });

    it('uses the artifact bucket as the staging location for the first step', function () {
      const { stagingLocation } = JSON.parse(steps[0].operation);
      expect(stagingLocation).to.include('local-artifact-bucket');
    });

    it('uses the staging bucket as the staging location for the second (last) step', function () {
      const { stagingLocation } = JSON.parse(steps[1].operation);
      expect(stagingLocation).to.include('dummy/p1');
    });
  });

  describe('when an operation has a destinationUrl', function () {
    const destUrlOperation = _.cloneDeep(operation);
    destUrlOperation.boundingRectangle = [1, 2, 3, 4];
    destUrlOperation.geojson = 'interesting shape';
    destUrlOperation.destinationUrl = 's3://dummy/p1';
    const service = new StubService(config, {}, destUrlOperation);
    const steps = service.createWorkflowSteps();

    it('is not synchronous', function () {
      expect(service.isSynchronous).to.equal(false);
      expect(service.operation.isSynchronous).to.equal(false);
    });

    it('creates three workflow steps', function () {
      expect(steps.length).to.equal(3);
    });

    it('uses the artifact bucket as the staging location for the first step', function () {
      const { stagingLocation } = JSON.parse(steps[0].operation);
      expect(stagingLocation).to.include('local-artifact-bucket');
    });

    it('uses the artifact bucket as the staging location for the second step', function () {
      const { stagingLocation } = JSON.parse(steps[1].operation);
      expect(stagingLocation).to.include('local-artifact-bucket');
    });

    it('uses the destinationUrl as the staging location for the last step', function () {
      const { stagingLocation } = JSON.parse(steps[2].operation);
      expect(stagingLocation).to.include('dummy/p1');
    });
  });

  describe('when a collection has matching umm-c conditional native_format', function () {
    const ummOperation = _.cloneDeep(operation);
    ummOperation.geojson = 'interesting shape';
    ummOperation.ummCollections = [{
      'meta': {
        'concept-id': 'C1234-TEST',
      },
      'umm': {
        'ArchiveAndDistributionInformation': {
          'FileArchiveInformation': [{
            'Format': 'netCDF-4',
            'FormatType': 'Native',
          }],
        },
      },
    }];
    const service = new StubService(config, {}, ummOperation);
    const steps = service.createWorkflowSteps();

    it('is not synchronous', function () {
      expect(service.isSynchronous).to.equal(false);
      expect(service.operation.isSynchronous).to.equal(false);
    });

    it('creates three workflow steps', function () {
      expect(steps.length).to.equal(3);
    });

    it('creates a first workflow step for query cmr', function () {
      expect(steps[0].serviceID).to.equal('query cmr');
    });

    it('creates a second step for conditional umm_c native_format', function () {
      expect(steps[1].serviceID).to.equal('format transformer');
    });

    it('creates a third and final workflow step for the shapefile subsetter', function () {
      expect(steps[2].serviceID).to.equal('shapefile subsetter');
    });
  });
});

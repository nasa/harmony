/* eslint-disable @typescript-eslint/no-explicit-any */
import chai, { expect } from 'chai';
import _ from 'lodash';

import {
  getServiceConfigs, loadServiceConfigs, loadServiceConfigsFromFile, validateServiceConfig,
  validateStepOperations,
} from '../../app/models/services';

// print out full objects instead of truncated ones when a test fails
chai.config.truncateThreshold = 0;

const cmrEndpoints = {
  'uat': 'https://cmr.uat.earthdata.nasa.gov',
  'prod': 'https://cmr.earthdata.nasa.gov',
};

const testServicesYmlFile = '../../../test/resources/services_with_unsupported_config.yml';

describe('validateStepOperations', function () {

  describe('when the step config conatins the concatenate operation', function () {
    const configs = loadServiceConfigsFromFile(cmrEndpoints.prod, testServicesYmlFile);
    const testConfig = configs[0];
    testConfig.steps[1].operations = ['concatenate'];
    describe('and the capabilities do not', function () {
      testConfig.capabilities = {};
      it('returns an error message', function () {
        expect(validateStepOperations(testConfig, testConfig.steps[1])).to.equal('Service with-unsupported-config step with image ghcr.io/podaac/l2ss-py:sit has operation \'concatenate\' which is not included in capabilities.');
      });
    });
    describe('and the capabilities do as well', function () {
      it('does not return an error message', function () {
        testConfig.capabilities.concatenation = true;
        expect(validateStepOperations(testConfig, testConfig.steps[1])).to.be.null;
      });
    });
  });

  describe('when the step config conatins the dimensionSubset operation', function () {
    const configs = loadServiceConfigsFromFile(cmrEndpoints.prod, testServicesYmlFile);
    const testConfig = configs[0];
    testConfig.steps[1].operations = ['dimensionSubset'];
    describe('and the capabilities do not', function () {
      testConfig.capabilities = {};
      it('returns an error message', function () {
        expect(validateStepOperations(testConfig, testConfig.steps[1])).to.equal('Service with-unsupported-config step with image ghcr.io/podaac/l2ss-py:sit has operation \'dimensionSubset\' which is not included in capabilities.');
      });
    });
    describe('and the capabilities do as well', function () {
      it('does not return an error message', function () {
        testConfig.capabilities.subsetting = { dimension: true };
        expect(validateStepOperations(testConfig, testConfig.steps[1])).to.be.null;
      });
    });
  });

  describe('when the step config conatins the extend operation', function () {
    const configs = loadServiceConfigsFromFile(cmrEndpoints.prod, testServicesYmlFile);
    const testConfig = configs[0];
    testConfig.steps[1].operations = ['extend'];
    describe('and the capabilities do not', function () {
      testConfig.capabilities = {};
      it('returns an error message', function () {
        expect(validateStepOperations(testConfig, testConfig.steps[1])).to.equal('Service with-unsupported-config step with image ghcr.io/podaac/l2ss-py:sit has operation \'extend\' which is not included in capabilities.');
      });
    });
    describe('and the capabilities do as well', function () {
      it('does not return an error message', function () {
        testConfig.capabilities.extend = true;
        expect(validateStepOperations(testConfig, testConfig.steps[1])).to.be.null;
      });
    });
  });

  describe('when the step config conatins the reproject operation', function () {
    const configs = loadServiceConfigsFromFile(cmrEndpoints.prod, testServicesYmlFile);
    const testConfig = configs[0];
    testConfig.steps[1].operations = ['reproject'];
    describe('and the capabilities do not', function () {
      testConfig.capabilities = {};
      it('returns an error message', function () {
        expect(validateStepOperations(testConfig, testConfig.steps[1])).to.equal('Service with-unsupported-config step with image ghcr.io/podaac/l2ss-py:sit has operation \'reproject\' which is not included in capabilities.');
      });
    });
    describe('and the capabilities do as well', function () {
      it('does not return an error message', function () {
        testConfig.capabilities.reprojection = true;
        expect(validateStepOperations(testConfig, testConfig.steps[1])).to.be.null;
      });
    });
  });

  describe('when the step config conatins the shapefileSubset operation', function () {
    const configs = loadServiceConfigsFromFile(cmrEndpoints.prod, testServicesYmlFile);
    const testConfig = configs[0];
    testConfig.steps[1].operations = ['shapefileSubset'];
    describe('and the capabilities do not', function () {
      testConfig.capabilities = {};
      it('returns an error message', function () {
        expect(validateStepOperations(testConfig, testConfig.steps[1])).to.equal('Service with-unsupported-config step with image ghcr.io/podaac/l2ss-py:sit has operation \'shapefileSubset\' which is not included in capabilities.');
      });
    });
    describe('and the capabilities do as well', function () {
      it('does not return an error message', function () {
        testConfig.capabilities.subsetting = { shape: true };
        expect(validateStepOperations(testConfig, testConfig.steps[1])).to.be.null;
      });
    });
  });

  describe('when the step config conatins the spatialSubset operation', function () {
    const configs = loadServiceConfigsFromFile(cmrEndpoints.prod, testServicesYmlFile);
    const testConfig = configs[0];
    testConfig.steps[1].operations = ['spatialSubset'];
    describe('and the capabilities do not', function () {
      testConfig.capabilities = {};
      it('returns an error message', function () {
        expect(validateStepOperations(testConfig, testConfig.steps[1])).to.equal('Service with-unsupported-config step with image ghcr.io/podaac/l2ss-py:sit has operation \'spatialSubset\' which is not included in capabilities.');
      });
    });
    describe('and the capabilities do as well', function () {
      it('does not return an error message', function () {
        testConfig.capabilities.subsetting = { bbox: true };
        expect(validateStepOperations(testConfig, testConfig.steps[1])).to.be.null;
      });
    });
  });

  describe('when the step config conatins the temporalSubset operation', function () {
    const configs = loadServiceConfigsFromFile(cmrEndpoints.prod, testServicesYmlFile);
    const testConfig = configs[0];
    testConfig.steps[1].operations = ['temporalSubset'];
    describe('and the capabilities do not', function () {
      testConfig.capabilities = {};
      it('returns an error message', function () {
        expect(validateStepOperations(testConfig, testConfig.steps[1])).to.equal('Service with-unsupported-config step with image ghcr.io/podaac/l2ss-py:sit has operation \'temporalSubset\' which is not included in capabilities.');
      });
    });
    describe('and the capabilities do as well', function () {
      it('does not return an error message', function () {
        testConfig.capabilities.subsetting = { temporal: true };
        expect(validateStepOperations(testConfig, testConfig.steps[1])).to.be.null;
      });
    });
  });

  describe('when the step config conatins the variableSubset operation', function () {
    const configs = loadServiceConfigsFromFile(cmrEndpoints.prod, testServicesYmlFile);
    const testConfig = configs[0];
    testConfig.steps[1].operations = ['variableSubset'];
    describe('and the capabilities do not', function () {
      testConfig.capabilities = {};
      it('returns an error message', function () {
        expect(validateStepOperations(testConfig, testConfig.steps[1])).to.equal('Service with-unsupported-config step with image ghcr.io/podaac/l2ss-py:sit has operation \'variableSubset\' which is not included in capabilities.');
      });
    });
    describe('and the capabilities do as well', function () {
      it('does not return an error message', function () {
        testConfig.capabilities.subsetting = { variable: true };
        expect(validateStepOperations(testConfig, testConfig.steps[1])).to.be.null;
      });
    });
  });
});

describe('services.yml exists requirement validation', function () {
  const validExists = [
    'areaAverage',
    'concatenate',
    'dimensionSubset',
    'extend',
    'pointSubset',
    'reformat',
    'reproject',
    'shapefileSubset',
    'spatialSubset',
    'temporalSubset',
    'timeAverage',
    'variableSubset',
  ] as const;

  validExists.forEach((exists) => {
    it(`accepts '${exists}' as an exists requirement`, function () {
      const configs = loadServiceConfigsFromFile(cmrEndpoints.prod, testServicesYmlFile);
      const config = configs[0];

      config.requirements = [
        { exists: [exists] },
      ];

      expect(() => validateServiceConfig(config)).to.not.throw();
    });
  });

  [
    'shouldConcatenate',
    'shouldDimensionSubset',
    'shouldExtend',
    'outputFormat',
    'crs',
    'shouldShapefileSubset',
    'shouldSpatialSubset',
    'shoudPointSubset',
    'shouldTemporalSubset',
    'shouldVariableSubset',
    'notValidOperation',
  ].forEach((exists) => {
    it(`rejects '${exists}' as an exists requirement`, function () {
      const configs = loadServiceConfigsFromFile(cmrEndpoints.prod, testServicesYmlFile);
      const config = configs[0];

      config.requirements = [
        { exists: [exists as any] },
      ];

      expect(() => validateServiceConfig(config))
        .to.throw(`invalid exists requirement '${exists}'`);
    });
  });

  it('rejects an exists requirement containing both a valid and invalid operation', function () {
    const configs = loadServiceConfigsFromFile(cmrEndpoints.prod, testServicesYmlFile);
    const config = configs[0];

    config.requirements = [
      {
        exists: ['variableSubset', 'notValidOperation' as any],
      },
    ];

    expect(() => validateServiceConfig(config))
      .to.throw("invalid exists requirement 'notValidOperation'");
  });

  it('accepts multiple valid exists operations in a single requirement', function () {
    const configs = loadServiceConfigsFromFile(cmrEndpoints.prod, testServicesYmlFile);
    const config = configs[0];

    config.requirements = [
      {
        exists: ['variableSubset', 'temporalSubset', 'spatialSubset'],
      },
    ];

    expect(() => validateServiceConfig(config)).to.not.throw();
  });
});

describe('services.yml format requirement validation', function () {
  /**
   * Returns a test service config with the given format requirements
   * @param format - the value of the format requirement
   * @returns the service config
   */
  function configWithFormatRequirement(
    format: any,
    outputFormats = ['image/tiff', 'application/x-zarr'],
  ): any {
    const configs = loadServiceConfigsFromFile(cmrEndpoints.prod, testServicesYmlFile);
    const config = configs[0];
    config.capabilities.output_formats = outputFormats;
    config.requirements = [{ format }];
    return config;
  }

  it('accepts a format requirement listing all of the output formats in the service capabilities', function () {
    const config = configWithFormatRequirement(['image/tiff', 'application/x-zarr']);
    expect(() => validateServiceConfig(config)).to.not.throw();
  });

  it('accepts a format requirement combined with an exists requirement', function () {
    const config = configWithFormatRequirement(['image/tiff'], ['image/tiff']);
    config.requirements.push({ exists: ['variableSubset'] });
    expect(() => validateServiceConfig(config)).to.not.throw();
  });

  it('rejects a format requirement for a format not in the service capabilities', function () {
    const config = configWithFormatRequirement(['image/tiff', 'image/png']);
    expect(() => validateServiceConfig(config))
      .to.throw("has format requirement 'image/png' which is not included in capabilities");
  });

  it('rejects output formats in the service capabilities that the format requirement makes unreachable', function () {
    const config = configWithFormatRequirement(['image/tiff']);
    expect(() => validateServiceConfig(config))
      .to.throw("lists output format 'application/x-zarr' in capabilities, but its format requirements mean it can never produce it");
  });

  it('rejects an empty format requirement', function () {
    const config = configWithFormatRequirement([]);
    expect(() => validateServiceConfig(config))
      .to.throw('format requirement that is not a non-empty list of formats');
  });

  it('rejects a format requirement that is not a list', function () {
    const config = configWithFormatRequirement('image/tiff');
    expect(() => validateServiceConfig(config))
      .to.throw('format requirement that is not a non-empty list of formats');
  });

  [null, false, ''].forEach((format) => {
    it(`rejects a format requirement of ${JSON.stringify(format)}`, function () {
      const config = configWithFormatRequirement(format);
      expect(() => validateServiceConfig(config))
        .to.throw('format requirement that is not a non-empty list of formats');
    });
  });

  it('accepts a requirement with no format key', function () {
    const config = configWithFormatRequirement(['image/tiff']);
    config.requirements = [{ exists: ['variableSubset'] }];
    expect(() => validateServiceConfig(config)).to.not.throw();
  });

  it('rejects format requirements with no format in common', function () {
    const config = configWithFormatRequirement(['image/tiff']);
    config.requirements.push({ format: ['application/x-zarr'] });
    expect(() => validateServiceConfig(config))
      .to.throw("lists output format 'image/tiff' in capabilities, but its format requirements mean it can never produce it");
  });

  it('accepts multiple format requirements that each list all of the output formats', function () {
    const config = configWithFormatRequirement(['image/tiff', 'application/x-zarr']);
    config.requirements.push({ format: ['application/x-zarr', 'image/tiff'] });
    expect(() => validateServiceConfig(config)).to.not.throw();
  });

  it('rejects multiple format requirements whose overlap leaves an output format unreachable', function () {
    const config = configWithFormatRequirement(['image/tiff', 'application/x-zarr']);
    config.requirements.push({ format: ['application/x-zarr'] });
    expect(() => validateServiceConfig(config))
      .to.throw("lists output format 'image/tiff' in capabilities, but its format requirements mean it can never produce it");
  });

  it('accepts a step format conditional with a reachable format', function () {
    const config = configWithFormatRequirement(['image/tiff', 'application/x-zarr']);
    config.steps[1].conditional = { format: ['image/tiff', ''] };
    expect(() => validateServiceConfig(config)).to.not.throw();
  });

  it('rejects a step format conditional that only matches when no format is requested', function () {
    const config = configWithFormatRequirement(['image/tiff', 'application/x-zarr']);
    config.steps[1].conditional = { format: [''] };
    expect(() => validateServiceConfig(config))
      .to.throw('has a format conditional that can never be met because of the service\'s format requirements');
  });

  it('accepts a step format conditional of no format when the service has no format requirement', function () {
    const config = configWithFormatRequirement(['image/tiff']);
    config.requirements = [];
    config.steps[1].conditional = { format: [''] };
    expect(() => validateServiceConfig(config)).to.not.throw();
  });

  it('rejects an unknown requirement key', function () {
    const config = configWithFormatRequirement(['image/tiff']);
    config.requirements = [{ formats: ['image/tiff'] }];
    expect(() => validateServiceConfig(config))
      .to.throw("invalid requirement key 'formats'. Valid keys are: exists, format");
  });
});

describe('Services.yml validation', function () {

  describe('harmony getServiceConfigs returned service configuaration is valid', function () {
    const configs = getServiceConfigs();
    configs.forEach(validateServiceConfig);
  });

  describe('harmony services.yaml UAT configuaration is valid', function () {
    const configs = loadServiceConfigs(cmrEndpoints.uat);
    configs.forEach(validateServiceConfig);
  });

  describe('harmony services.yaml PROD configuaration is valid', function () {
    const configs = loadServiceConfigs(cmrEndpoints.prod);
    configs.forEach(validateServiceConfig);
  });

  describe('no umm-s in services.yml configuration in UAT is invalid', function () {
    it('throws an exception', function () {
      const configs = loadServiceConfigsFromFile(cmrEndpoints.uat, '../../../test/resources/services_no_umm_s_uat.yml');
      expect(() => configs.forEach(validateServiceConfig)).to.throw(/There must be one and only one umm_s record configured as a string for harmony service: missing-umm-s/);
    });
  });

  describe('can override a missing UMM-S entry with a variable with a list of collections', function () {
    it('does not throw an exception', function () {
      process.env.MISSING_UMM_S_UAT_COLLECTIONS = 'C1-PROV1';
      const configs = loadServiceConfigsFromFile(cmrEndpoints.uat, '../../../test/resources/services_no_umm_s_uat.yml');
      expect(() => configs.forEach(validateServiceConfig)).to.not.throw();
      delete process.env.MISSING_UMM_S_UAT_COLLECTIONS;
    });
  });

  describe('no umm-s in services.yml configuration in PROD is invalid', function () {
    it('throws an exception', function () {
      const configs = loadServiceConfigsFromFile(cmrEndpoints.prod, '../../../test/resources/services_no_umm_s_prod.yml');
      expect(() => configs.forEach(validateServiceConfig)).to.throw(/There must be one and only one umm_s record configured as a string for harmony service: missing_umm_s_prod/);
    });
  });

  describe('services.yml with umm-s as a list in UAT is invalid', function () {
    it('throws an exception', function () {
      const configs = loadServiceConfigsFromFile(cmrEndpoints.uat, '../../../test/resources/services_umm_s_not_string_uat.yml');
      expect(() => configs.forEach(validateServiceConfig)).to.throw(/There must be one and only one umm_s record configured as a string for harmony service: umm_s_not_string/);
    });
  });

  describe('services.yml with umm-s as a list in PROD is invalid', function () {
    it('throws an exception', function () {
      const configs = loadServiceConfigsFromFile(cmrEndpoints.prod, '../../../test/resources/services_umm_s_not_string_prod.yml');
      expect(() => configs.forEach(validateServiceConfig)).to.throw(/There must be one and only one umm_s record configured as a string for harmony service: umm_s_not_string/);
    });
  });

  describe('services.yml with collections configuration in UAT is invalid', function () {
    it('throws an exception', function () {
      const configs = loadServiceConfigsFromFile(cmrEndpoints.uat, '../../../test/resources/services_with_colls_uat.yml');
      expect(() => configs.forEach(validateServiceConfig)).to.throw(/Collections cannot be configured for harmony service: with-collections, use umm_s instead./);
    });
  });

  describe('services.yml with collections configuration in PROD is invalid', function () {
    it('throws an exception', function () {
      const configs = loadServiceConfigsFromFile(cmrEndpoints.prod, '../../../test/resources/services_with_colls_prod.yml');
      expect(() => configs.forEach(validateServiceConfig)).to.throw(/Collections cannot be configured for harmony service: with-collections, use umm_s instead./);
    });
  });

  describe('services.yml with unset is_sequential for query-cmr in UAT is invalid', function () {
    it('throws an exception', function () {
      const configs = loadServiceConfigsFromFile(cmrEndpoints.uat, '../../../test/resources/services_with_unset_is_sequential_query_cmr_uat.yml');
      expect(() => configs.forEach(validateServiceConfig)).to.throw(/Invalid is_sequential undefined. query-cmr steps must always have sequential = true./);
    });
  });

  describe('services.yml with unset is_sequential for query-cmr in PROD is invalid', function () {
    it('throws an exception', function () {
      const configs = loadServiceConfigsFromFile(cmrEndpoints.prod, '../../../test/resources/services_with_unset_is_sequential_query_cmr_prod.yml');
      expect(() => configs.forEach(validateServiceConfig)).to.throw(/Invalid is_sequential undefined. query-cmr steps must always have sequential = true./);
    });
  });

  describe('services.yml with false is_sequential for query-cmr in UAT is invalid', function () {
    it('throws an exception', function () {
      const configs = loadServiceConfigsFromFile(cmrEndpoints.uat, '../../../test/resources/services_with_false_is_sequential_query_cmr_uat.yml');
      expect(() => configs.forEach(validateServiceConfig)).to.throw(/Invalid is_sequential false. query-cmr steps must always have sequential = true./);
    });
  });

  describe('services.yml with false is_sequential for query-cmr in PROD is invalid', function () {
    it('throws an exception', function () {
      const configs = loadServiceConfigsFromFile(cmrEndpoints.prod, '../../../test/resources/services_with_false_is_sequential_query_cmr_prod.yml');
      expect(() => configs.forEach(validateServiceConfig)).to.throw(/Invalid is_sequential false. query-cmr steps must always have sequential = true./);
    });
  });

  describe('services.yml with service step with invalid operation is invalid', function () {
    it('throws an exception', function () {
      const configs = loadServiceConfigsFromFile(cmrEndpoints.prod, '../../../test/resources/services_with_invalid_step_operations.yml');
      expect(() => configs.forEach(validateServiceConfig)).to.throw(/Service with-invalid-step-operation step with image .*? has invalid operation 'foo'./);
    });
  });

  describe('services.yml with service step with invalid exists conditional is invalid', function () {
    it('throws an exception', function () {
      const configs = loadServiceConfigsFromFile(cmrEndpoints.prod, '../../../test/resources/services_with_invalid_exists_condition.yml');
      expect(() => configs.forEach(validateServiceConfig)).to.throw(/Service with-invalid-exists-condition step with image .*? has invalid exists conditional 'reformat'./);
    });
  });

  describe('services.yml with service step with invalid format conditional is invalid', function () {
    it('throws an exception', function () {
      const configs = loadServiceConfigsFromFile(cmrEndpoints.prod, '../../../test/resources/services_with_invalid_format_condition.yml');
      expect(() => configs.forEach(validateServiceConfig)).to.throw(/Service with-invalid-format-condition step with image .*? has format conditional 'image\/png' which is not included in capabilities./);
    });
  });

  describe('services.yml with service step with unsupported step operation is invalid', function () {
    it('throws an exception', function () {
      const configs = loadServiceConfigsFromFile(cmrEndpoints.prod, testServicesYmlFile);
      expect(() => configs.forEach(validateServiceConfig)).to.throw(/Service with-unsupported-step-operation step with image .*? has operation 'variableSubset' which is not included in capabilities./);
    });
  });
});

describe('loadServiceConfigsFromFile enabled flag', function () {
  const enabledFlagsYmlFile = '../../../test/resources/services_with_enabled_flags.yml';

  /**
   * Loads the enabled flags test services with the given env value for the enabled flag
   *
   * @param value - The value for TEST_SERVICE_ENABLED_FLAG, or undefined to leave it unset
   * @returns the names of the loaded services
   */
  function loadServiceNames(value: string | undefined): string[] {
    const original = process.env.TEST_SERVICE_ENABLED_FLAG;
    if (value === undefined) {
      delete process.env.TEST_SERVICE_ENABLED_FLAG;
    } else {
      process.env.TEST_SERVICE_ENABLED_FLAG = value;
    }
    try {
      return loadServiceConfigsFromFile(cmrEndpoints.prod, enabledFlagsYmlFile).map((c) => c.name);
    } finally {
      if (original === undefined) {
        delete process.env.TEST_SERVICE_ENABLED_FLAG;
      } else {
        process.env.TEST_SERVICE_ENABLED_FLAG = original;
      }
    }
  }

  it('loads services with no enabled flag or enabled: true, and skips enabled: false', function () {
    expect(loadServiceNames('false')).to.eql(['no-enabled-flag', 'enabled-true']);
  });

  it('loads a service whose enabled flag is set to "true" from the environment', function () {
    expect(loadServiceNames('true')).to.include('enabled-from-env');
  });

  for (const value of ['false', '0', '1', 'yes', 'TRUE', '', undefined]) {
    it(`skips a service whose enabled flag is set to ${JSON.stringify(value)} from the environment`, function () {
      expect(loadServiceNames(value)).to.not.include('enabled-from-env');
    });
  }
});

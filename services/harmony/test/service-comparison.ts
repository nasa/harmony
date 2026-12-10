import { expect } from 'chai';
import { describe, it } from 'mocha';

import { allConfigValidations, allValidations } from '../../../scripts/service-comparison';
import { ServiceConfig } from '../app/models/services/base-service';


describe('service-comparison.ts', function () {
  describe('validateFormatRequirements', function () {
    const validateFormatRequirementsFn = allConfigValidations[0];
    const tiff = 'image/tiff';
    const zarr = 'application/x-zarr';

    /**
     * Returns a service config with the given output formats, requirements and step conditional
     * @param outputFormats - the output formats in the service capabilities
     * @param requirements - the service requirements
     * @param conditionalFormat - the format conditional for the second step, if any
     * @returns the service config
     */
    function buildConfig(
      outputFormats: string[],
      requirements: ServiceConfig<unknown>['requirements'],
      conditionalFormat?: string[],
    ): ServiceConfig<unknown> {
      return {
        name: 'format-service',
        capabilities: { output_formats: outputFormats },
        requirements,
        steps: [
          { image: 'query-cmr' },
          { image: 'reformatter', ...(conditionalFormat && { conditional: { format: conditionalFormat } }) },
        ],
      };
    }

    it('returns no errors when the service has no format requirement', function () {
      expect(validateFormatRequirementsFn(buildConfig([tiff, zarr], [], ['']))).to.eql([]);
    });

    it('returns no errors when the format requirement lists all of the output formats', function () {
      expect(validateFormatRequirementsFn(buildConfig([tiff, zarr], [{ format: [zarr, tiff] }]))).to.eql([]);
    });

    it('returns no errors when multiple format requirements each list all of the output formats', function () {
      const config = buildConfig([tiff, zarr], [{ format: [tiff, zarr] }, { format: [zarr, tiff] }]);
      expect(validateFormatRequirementsFn(config)).to.eql([]);
    });

    it('returns no errors for a step format conditional with a reachable format', function () {
      const config = buildConfig([tiff, zarr], [{ format: [tiff, zarr] }], [tiff, '']);
      expect(validateFormatRequirementsFn(config)).to.eql([]);
    });

    it('returns an error for a format requirement not in the output formats', function () {
      const config = buildConfig([tiff], [{ format: [tiff, 'image/png'] }]);
      expect(validateFormatRequirementsFn(config)).to.eql([
        "Format requirement 'image/png' is not included in capabilities.output_formats.",
      ]);
    });

    it('returns an error for an output format the format requirement makes unreachable', function () {
      const config = buildConfig([tiff, zarr], [{ format: [tiff] }]);
      expect(validateFormatRequirementsFn(config)).to.eql([
        `Output format '${zarr}' is listed in capabilities.output_formats, but the format requirements mean the service can never produce it.`,
      ]);
    });

    it('returns errors for format requirements with no format in common', function () {
      const config = buildConfig([tiff, zarr], [{ format: [tiff] }, { format: [zarr] }]);
      expect(validateFormatRequirementsFn(config)).to.eql([
        `Output format '${tiff}' is listed in capabilities.output_formats, but the format requirements mean the service can never produce it.`,
        `Output format '${zarr}' is listed in capabilities.output_formats, but the format requirements mean the service can never produce it.`,
      ]);
    });

    it('returns an error for a step format conditional that can never be met', function () {
      const config = buildConfig([tiff, zarr], [{ format: [tiff, zarr] }], ['']);
      expect(validateFormatRequirementsFn(config)).to.eql([
        'Step with image reformatter has a format conditional that can never be met because of the format requirements.',
      ]);
    });
  });

  describe('validateCapabilityKeys', function () {
    const validateCapabilityKeysFn = allConfigValidations[1];

    it('returns no errors when capabilities only contains known keys', function () {
      const config: ServiceConfig<unknown> = {
        capabilities: {
          subsetting: { bbox: true, variable: true },
          averaging: { time: true },
          output_formats: ['image/tiff'],
          reprojection: true,
        },
        requirements: [{ format: ['image/tiff'] }],
      };
      expect(validateCapabilityKeysFn(config)).to.eql([]);
    });

    it('returns no errors when the service has no capabilities', function () {
      expect(validateCapabilityKeysFn({ name: 'no-capabilities' })).to.eql([]);
    });

    it('returns an error for requirements indented under capabilities', function () {
      const config = {
        capabilities: {
          output_formats: ['image/tiff', 'image/png'],
          requirements: [{ format: ['image/png'] }],
        },
      } as ServiceConfig<unknown>;
      expect(validateCapabilityKeysFn(config)).to.eql([
        "Unknown key 'requirements' in capabilities will be ignored. Check its spelling and indentation.",
      ]);
    });

    it('returns errors for unknown keys in subsetting and averaging', function () {
      const config = {
        capabilities: {
          subsetting: { bbox: true, shapefile: true },
          averaging: { time: true, spatial: true },
        },
      } as ServiceConfig<unknown>;
      expect(validateCapabilityKeysFn(config)).to.eql([
        "Unknown key 'shapefile' in capabilities.subsetting will be ignored. Check its spelling and indentation.",
        "Unknown key 'spatial' in capabilities.averaging will be ignored. Check its spelling and indentation.",
      ]);
    });
  });

  describe('validateConcatenation', async function () {
    const validateConcatenationFn = allValidations[3];
    describe('when concatenate by default is true for the Harmony config and false for the UMM-S record', async function () {
      const ummRecord = {
        meta: {
          'concept-id': 'service-a',
        },
        umm: {
          Name: 'harmony subsetter',
          ServiceOptions: {
            Aggregation: {
              Concatenate: {
                ConcatenateDefault: false,
              },
            },
          },
        },
      };
      const harmonyConfig: ServiceConfig<unknown> = {
        capabilities: {
          concatenation: true,
          concatenate_by_default: true,
        },
      };
      it('returns an error describing the condition', function () {
        const error = validateConcatenationFn(ummRecord, harmonyConfig);
        expect(error).to.eq('Concatenate by default mismatch: harmony is true and UMM-S is false.');
      });
    });
    describe('when concatenate by default is false for the Harmony config and true for the UMM-S record', async function () {
      const ummRecord = {
        meta: {
          'concept-id': 'service-a',
        },
        umm: {
          Name: 'harmony subsetter',
          ServiceOptions: {
            Aggregation: {
              Concatenate: {
                ConcatenateDefault: true,
              },
            },
          },
        },
      };
      const harmonyConfig: ServiceConfig<unknown> = {
        capabilities: {
          concatenation: true,
          concatenate_by_default: false,
        },
      };
      it('returns an error describing the condition', function () {
        const error = validateConcatenationFn(ummRecord, harmonyConfig);
        expect(error).to.eq('Concatenate by default mismatch: harmony is false and UMM-S is true.');
      });
    });
    describe('when the UMM-S record matches the Harmony config (both support concatenation and concatenate by default)', async function () {
      const ummRecord = {
        meta: {
          'concept-id': 'service-a',
        },
        umm: {
          Name: 'harmony subsetter',
          ServiceOptions: {
            Aggregation: {
              Concatenate: {
                ConcatenateDefault: true,
              },
            },
          },
        },
      };
      const harmonyConfig: ServiceConfig<unknown> = {
        capabilities: {
          concatenation: true,
          concatenate_by_default: true,
        },
      };
      it('returns an empty string', function () {
        const error = validateConcatenationFn(ummRecord, harmonyConfig);
        expect(error).to.eq('');
      });
    });
    describe('when the UMM-S record matches the Harmony config (both do not support concatenation)', async function () {
      const ummRecord = {
        meta: {
          'concept-id': 'service-a',
        },
        umm: {
          Name: 'harmony subsetter',
          ServiceOptions: {

          },
        },
      };
      const harmonyConfig: ServiceConfig<unknown> = {
        capabilities: {
          concatenation: false,
          concatenate_by_default: false,
        },
      };
      it('returns an empty string', function () {
        const error = validateConcatenationFn(ummRecord, harmonyConfig);
        expect(error).to.eq('');
      });
    });
    describe('when the UMM-S record has no Concatenate property and the Harmony config has concatenation=true', async function () {
      const ummRecord = {
        meta: {
          'concept-id': 'service-a',
        },
        umm: {
          Name: 'harmony subsetter',
          ServiceOptions: {
            Aggregation: {

            },
          },
        },
      };
      const harmonyConfig: ServiceConfig<unknown> = {
        capabilities: {
          concatenation: true,
          concatenate_by_default: true,
        },
      };
      it('returns an error describing the condition', function () {
        const error = validateConcatenationFn(ummRecord, harmonyConfig);
        expect(error).to.eq('Concatenation mismatch: harmony is true and UMM-S is false. Concatenate by default mismatch: harmony is true and UMM-S is false.');
      });
    });
    describe('when the UMM-S record has no Aggregation property and Harmony has concatenation=true', async function () {
      const ummRecord = {
        meta: {
          'concept-id': 'service-a',
        },
        umm: {
          Name: 'harmony subsetter',
          ServiceOptions: {

          },
        },
      };
      const harmonyConfig: ServiceConfig<unknown> = {
        capabilities: {
          concatenation: true,
          concatenate_by_default: true,
        },
      };
      it('returns an error describing the condition', function () {
        const error = validateConcatenationFn(ummRecord, harmonyConfig);
        expect(error).to.eq('Concatenation mismatch: harmony is true and UMM-S is false. Concatenate by default mismatch: harmony is true and UMM-S is false.');
      });
    });
    describe('when the UMM-S record has Concatenation and Harmony has concatenation=false', async function () {
      const ummRecord = {
        meta: {
          'concept-id': 'service-a',
        },
        umm: {
          Name: 'harmony subsetter',
          ServiceOptions: {
            Aggregation: {
              Concatenate: {
                ConcatenateDefault: false,
              },
            },
          },
        },
      };
      const harmonyConfig: ServiceConfig<unknown> = {
        capabilities: {
          concatenation: false,
          concatenate_by_default: false,
        },
      };
      it('returns an error describing the condition', function () {
        const error = validateConcatenationFn(ummRecord, harmonyConfig);
        expect(error).to.eq('Concatenation mismatch: harmony is false and UMM-S is true.');
      });
    });
  });
});

import { readFileSync } from 'fs';
import * as path from 'path';

import {
  IsInt, IsNotEmpty, Matches, Min, Validate, ValidateIf, ValidationArguments, ValidatorConstraint,
  ValidatorConstraintInterface,
} from 'class-validator';

import { HarmonyEnv, memorySizeRegex } from '../../../../packages/util/env';

// The ANALYTICS_QUERY_SHARED_SECRET in env-defaults, which is only acceptable for local development
export const LOCAL_SHARED_SECRET = 'local-development-only';

// The TLS settings, by property, with their environment variable names for messages
const TLS_FILES = {
  analyticsQueryTlsCertFile: 'ANALYTICS_QUERY_TLS_CERT_FILE',
  analyticsQueryTlsKeyFile: 'ANALYTICS_QUERY_TLS_KEY_FILE',
} as const;
type TlsProperty = keyof typeof TLS_FILES;

/**
 * Get the problem with one of the TLS settings: they must be set together (to serve HTTPS) or not
 * at all (to serve HTTP), and a file that is set must be readable
 *
 * @param settings - the settings
 * @param property - the setting to check
 * @returns the problem, or null if there is none
 */
function tlsFileProblem(settings: { [p in TlsProperty]?: unknown }, property: TlsProperty): string | null {
  const other = property === 'analyticsQueryTlsCertFile' ? 'analyticsQueryTlsKeyFile' : 'analyticsQueryTlsCertFile';
  const file = settings[property] ? String(settings[property]) : '';
  if (!file) {
    return settings[other]
      ? `${TLS_FILES[property]} must be set when ${TLS_FILES[other]} is: set both to serve HTTPS, or neither to serve HTTP`
      : null;
  }
  try {
    readFileSync(file);
  } catch (e) {
    return `${TLS_FILES[property]} (${file}) can't be read: ${e.code ?? e.message}`;
  }
  return null;
}

/**
 * Checks a TLS setting (see tlsFileProblem)
 */
@ValidatorConstraint({ name: 'tlsFile' })
class TlsFile implements ValidatorConstraintInterface {
  validate(_value: unknown, args: ValidationArguments): boolean {
    return tlsFileProblem(args.object, args.property as TlsProperty) === null;
  }

  defaultMessage(args: ValidationArguments): string {
    return tlsFileProblem(args.object, args.property as TlsProperty);
  }
}

//
// env module
// Sets up the environment variables for the analytics query service using the base environment
// variables and some specific to this service
//

export class AnalyticsQueryHarmonyEnv extends HarmonyEnv {

  // The PEM certificate and private key to serve HTTPS with. Neither set serves plain HTTP.
  @Validate(TlsFile)
  analyticsQueryTlsCertFile: string;

  @Validate(TlsFile)
  analyticsQueryTlsKeyFile: string;

  @ValidateIf(obj => obj.useLocalstack === false && !obj.analyticsQueryFixturePath)
  @IsNotEmpty()
  s3TableBucketArn: string;

  @IsNotEmpty()
  @ValidateIf(obj => obj.useLocalstack === false)
  @Matches(new RegExp(`^(?!${LOCAL_SHARED_SECRET}$)`), {
    message: 'ANALYTICS_QUERY_SHARED_SECRET must be set to a real secret outside local development',
  })
  analyticsQuerySharedSecret: string;

  @Matches(memorySizeRegex)
  analyticsQueryMemoryLimit: string;

  @IsInt()
  @Min(1)
  analyticsQueryThreads: number;

  @IsInt()
  @Min(1)
  analyticsQueryMaxConcurrent: number;

  @IsInt()
  @Min(0)
  analyticsQueryMaxWaiting: number;

  @IsInt()
  @Min(1)
  analyticsQueryTimeoutMs: number;

  @IsInt()
  @Min(1)
  analyticsQueryValidateTimeoutMs: number;

  @IsInt()
  @Min(1)
  analyticsQueryMaxRows: number;

  @IsInt()
  @Min(0)
  analyticsSchemaCacheSeconds: number;

  @IsInt()
  @Min(0)
  analyticsQueryInstanceMaxAgeMinutes: number;

  analyticsQueryFixturePath: string;
}

const localPath = path.resolve(__dirname, '../../env-defaults');

// validate the env vars
const analyticsQueryHarmonyEnvObj = new AnalyticsQueryHarmonyEnv(localPath);
analyticsQueryHarmonyEnvObj.validate();

export default analyticsQueryHarmonyEnvObj;

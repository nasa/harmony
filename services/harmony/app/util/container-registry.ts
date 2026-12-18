import { ECRClient, DescribeImagesCommand, ECRClientConfig, DescribeImagesCommandInput } from '@aws-sdk/client-ecr';

import env from './env';
import logger from './log';

// Registry used for image names that don't include a registry host, e.g. harmonyservices/query-cmr
const DOCKER_HUB_REGISTRY = 'registry-1.docker.io';

// Host names that docker treats as Docker Hub. Only DOCKER_HUB_REGISTRY serves the registry API;
// docker.io redirects to www.docker.com
const DOCKER_HUB_HOSTS = ['docker.io', 'index.docker.io', DOCKER_HUB_REGISTRY];

// Accept both single-platform manifests and multi-platform indexes in OCI and Docker formats
const MANIFEST_ACCEPT_HEADER = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

const REGISTRY_REQUEST_TIMEOUT_MS = 10_000;

export interface ImageNameComponents {
  registry: string;
  repository: string;
  tag: string;
}

export interface ImageDetails {
  imageDigest: string;
  lastUpdated: Date;
}

export class ECR {
  private ecr: ECRClient;

  /**
   * Builds and returns an Elastic Container Registry object for interacting with the
   * AWS SDK.
   *
   * @param overrides - values to set when constructing the underlying ECR.
   */
  constructor(overrides?: object) {
    this.ecr = this._getECR(overrides);
  }

  /**
   * Returns a new ECR client object.
   *
   * @param overrides - values to set when constructing the underlying ECR.
   */
  private _getECR(overrides?: object): ECRClient {
    const endpointSettings: ECRClientConfig = {};
    if (env.useLocalstack === true) {
      endpointSettings.endpoint = `http://${env.localstackHost}:4566`;
    }

    return new ECRClient({
      region: env.awsDefaultRegion,
      ...endpointSettings,
      ...overrides,
    });
  }

  /**
   * Returns image information from ECR for the given image repository and tag.
   * @param repository - the image repository (e.g. harmonyservices/service-example)
   * @param tag - the image tag
   * @param registryId - the registry ID/AWS account ID where the image lives (optional -- may
   * not always be available)
   * @returns A Promise containing ImageDetails or null if the image/tag does not exist
   */
  async describeImage(repository: string, tag: string, registryId?: string): Promise<ImageDetails> {
    let cmd: DescribeImagesCommandInput = {
      repositoryName: repository,
      imageIds: [{ imageTag: tag }],
    };
    if (registryId) {
      cmd = { ...cmd, registryId };
    }
    const command = new DescribeImagesCommand(cmd);
    let response;
    try {
      response = await this.ecr.send(command);
    } catch (e) {
      // The `send` command will throw an exception if the image does not exist.
      // We handle this by returning `null`. Any other exceptions are re-thrown.
      if (e instanceof Error && e.message.includes('does not exist')) {
        return null;
      }
      throw e;
    }

    if (response.imageDetails) {
      const image = response.imageDetails[0];

      return {
        imageDigest: image.imageDigest,
        lastUpdated: new Date(image.imagePushedAt),
      };
    }
    return null;
  }
}

/**
 * Returns the default container registry for this instance of Harmony.
 *
 * @returns the default container registry for Harmony.
 */
export function defaultContainerRegistry(): ECR {
  return new ECR({});
}

/**
 * Break an image name down into its registry, repository, and tag, following the same rules as
 * docker: the first path component is the registry host only if it looks like a host name,
 * otherwise the image is on Docker Hub, where single component names are under `library/`.
 * @param name - The full name of the image including tag, e.g. ghcr.io/nasa/harmony-swath-projector:1.0.0
 * @returns the components of the image name, or null if the name does not include a tag
 */
export function imageNameToComponents(name: string): ImageNameComponents {
  const tagSeparatorIndex = name.lastIndexOf(':');
  // A colon before the last slash is a registry port rather than a tag separator
  if (tagSeparatorIndex <= name.lastIndexOf('/')) return null;

  const nameWithoutTag = name.slice(0, tagSeparatorIndex);
  const tag = name.slice(tagSeparatorIndex + 1);
  if (!nameWithoutTag || !tag) return null;

  const [firstComponent, ...otherComponents] = nameWithoutTag.split('/');
  const hasRegistryHost = otherComponents.length > 0
    && (firstComponent.includes('.') || firstComponent.includes(':') || firstComponent === 'localhost');
  if (hasRegistryHost && !DOCKER_HUB_HOSTS.includes(firstComponent)) {
    return { registry: firstComponent, repository: otherComponents.join('/'), tag };
  }

  const repositoryPath = hasRegistryHost ? otherComponents.join('/') : nameWithoutTag;
  const repository = repositoryPath.includes('/') ? repositoryPath : `library/${repositoryPath}`;
  return { registry: DOCKER_HUB_REGISTRY, repository, tag };
}

/**
 * Parse the parameters of a `WWW-Authenticate: Bearer ...` challenge header
 * @param header - The value of the WWW-Authenticate header
 * @returns the challenge parameters (realm, service, scope), or null if it is not a bearer challenge
 */
function parseBearerChallenge(header: string | null): Record<string, string> {
  if (!header?.toLowerCase().startsWith('bearer ')) return null;
  const params = {};
  for (const [, key, value] of header.slice('bearer '.length).matchAll(/(\w+)="([^"]*)"/g)) {
    params[key] = value;
  }
  return params;
}

/**
 * Request an anonymous pull token from the token service named in a registry's bearer challenge
 * @param challenge - The parsed bearer challenge parameters
 * @param repository - The image repository to request pull access to
 * @returns A Promise containing the token, or null if the token service did not provide one
 */
async function getAnonymousPullToken(
  challenge: Record<string, string>, repository: string,
): Promise<string> {
  const tokenUrl = new URL(challenge.realm);
  if (challenge.service) tokenUrl.searchParams.set('service', challenge.service);
  tokenUrl.searchParams.set('scope', challenge.scope ?? `repository:${repository}:pull`);

  const response = await fetch(tokenUrl, { signal: AbortSignal.timeout(REGISTRY_REQUEST_TIMEOUT_MS) });
  if (!response.ok) {
    logger.warn(`Token request to ${tokenUrl.origin} failed with status ${response.status}`);
    return null;
  }
  const body = await response.json();
  return body?.token ?? body?.access_token ?? null;
}

/**
 * Check whether a tagged image exists in its (non-ECR) container registry, using the registry
 * HTTP API with anonymous access. This doesn't rely on any CLI tools being installed, so it works
 * from inside the Harmony container.
 * @param imageName - The full name of the image including tag, e.g. ghcr.io/nasa/harmony-swath-projector:1.0.0
 * @returns A Promise containing `true` if the registry has a manifest for the tag, `false` otherwise
 */
export async function isImageReachable(imageName: string): Promise<boolean> {
  const components = imageNameToComponents(imageName);
  if (!components) {
    logger.warn(`Unable to parse the registry, repository, and tag from image name ${imageName}`);
    return false;
  }

  const { registry, repository, tag } = components;
  const manifestUrl = `https://${registry}/v2/${repository}/manifests/${encodeURIComponent(tag)}`;
  const requestManifest = (token?: string): Promise<Response> => fetch(manifestUrl, {
    // HEAD rather than GET so checks don't count against Docker Hub pull rate limits
    method: 'HEAD',
    headers: {
      Accept: MANIFEST_ACCEPT_HEADER,
      ...(token && { Authorization: `Bearer ${token}` }),
    },
    signal: AbortSignal.timeout(REGISTRY_REQUEST_TIMEOUT_MS),
  });

  try {
    let response = await requestManifest();
    if (response.status === 401) {
      // Registries such as ghcr.io and Docker Hub require a token even for public images
      const challenge = parseBearerChallenge(response.headers.get('www-authenticate'));
      const token = challenge?.realm ? await getAnonymousPullToken(challenge, repository) : null;
      if (!token) {
        logger.warn(`Unable to get an anonymous pull token for ${imageName}`);
        return false;
      }
      response = await requestManifest(token);
    }

    if (!response.ok) {
      logger.warn(`Manifest request for ${imageName} failed with status ${response.status}`);
    }
    return response.ok;
  } catch (e) {
    logger.warn(`Unable to check whether ${imageName} is reachable`);
    logger.warn(e);
    return false;
  }
}

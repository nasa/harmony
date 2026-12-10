const defaultQuality = 1.0;
// Parameter names are case insensitive, so Q=0.5 is the same as q=0.5
const qualityValueRegex = /^q=(.*)$/i;

/**
 * Returns an array of mime-type objects in descending order of quality value
 * @param acceptHeader - The full accept header string value
 * @returns an array of objects with two fields, mimeType (String) and
 *     qualityValue (Float);
 */
export function parseAcceptHeader(acceptHeader: string): Array<object> {
  const values = acceptHeader.split(',').map((v) => v.trim());
  const mimeTypeMaps = values.map((v) => {
    const [mimeType, ...parameters] = v.split(';').map((p) => p.trim());
    const qvString = parameters.find((param) => param.match(qualityValueRegex));
    if (qvString) {
      const qvValue = parseFloat(qvString.match(qualityValueRegex)[1]);
      const qualityValue = Number.isNaN(qvValue) ? defaultQuality : qvValue;
      return { mimeType, qualityValue };
    }
    return { mimeType, qualityValue: defaultQuality };
  });
  // Order the mime-types such that the highest quality is first
  // and if there is a tie the first in the list is used
  return mimeTypeMaps.sort((a, b) => (b.qualityValue - a.qualityValue));
}

const anyWildcard1 = '*/*';
const anyWildcard2 = '*';

/**
 * Returns true if the accept header allows any mime-type
 * @param acceptHeader - the value of the accept header
 * @returns true if the accept header allows any mime-type and false otherwise
 */
export function allowsAny(acceptHeader: string): boolean {
  return (acceptHeader === anyWildcard1 || acceptHeader === anyWildcard2);
}

/**
 * Returns true if the mimeType provided is a match against the provided accept header
 * @param mimeType - The mime-type trying to match against
 * @param acceptHeader - The accept header
 * @returns true if the mimeType is a match for the accept header and false otherwise
 */
export function isMimeTypeAccepted(mimeType: string, acceptHeader: string): boolean {
  if (allowsAny(acceptHeader)) {
    return true;
  }
  const headerValue = acceptHeader
    .replace('*', '.*')
    .replace('+', '\\+')
    .replace('/', '\\/');
  const re = new RegExp(`^${headerValue}$`);
  return !!mimeType.match(re);
}

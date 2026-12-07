const MAX_ENDPOINT_LENGTH = 1024;

const EXACT_HOSTS = ['fcm.googleapis.com'];
const HOST_SUFFIXES = ['.push.apple.com', '.push.services.mozilla.com', '.notify.windows.com'];

const BASE64URL = /^[A-Za-z0-9_-]+$/;

/** Decodes unpadded base64url to exactly `length` bytes; null for anything else, padding and non-canonical spellings included. */
export function decodeBase64url(value: string, length: number): Buffer | null {
  if (!BASE64URL.test(value)) return null;
  const bytes = Buffer.from(value, 'base64url');
  return bytes.length === length && bytes.toString('base64url') === value ? bytes : null;
}

/**
 * The server posts to a URL the browser names, so it only goes to the push services of the browsers that exist: https on the
 * default port, no credentials in the URL, and a host that is one of theirs. Checked at subscribe and again before every send.
 */
export function isAllowedPushEndpoint(endpoint: string): boolean {
  if (endpoint.length > MAX_ENDPOINT_LENGTH) return false;
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.port !== '' || url.username !== '' || url.password !== '') return false;
  return EXACT_HOSTS.includes(url.hostname) || HOST_SUFFIXES.some((suffix) => url.hostname.endsWith(suffix));
}

/** The browser's P-256 key (an uncompressed point) as it hands it over. */
export function isPushPublicKey(value: string): boolean {
  return decodeBase64url(value, 65)?.[0] === 0x04;
}

/** The browser's 16-byte authentication secret. */
export function isPushAuthSecret(value: string): boolean {
  return decodeBase64url(value, 16) !== null;
}

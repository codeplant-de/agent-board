import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { generateVAPIDKeys } from 'web-push';
import { isAllowedPushEndpoint, isPushAuthSecret, isPushPublicKey } from './endpoint';

describe('isAllowedPushEndpoint', () => {
  it.each([
    'https://fcm.googleapis.com/fcm/send/abc',
    'https://fcm.googleapis.com:443/fcm/send/abc',
    'https://web.push.apple.com/QGxyz',
    'https://updates.push.services.mozilla.com/wpush/v2/abc',
    'https://par02p.notify.windows.com/w/?token=abc',
  ])('accepts %s', (endpoint) => {
    expect(isAllowedPushEndpoint(endpoint)).toBe(true);
  });

  it.each([
    ['http instead of https', 'http://fcm.googleapis.com/fcm/send/abc'],
    ['another host', 'https://example.com/push'],
    ['a port other than 443', 'https://fcm.googleapis.com:8443/fcm/send/abc'],
    ['credentials in the URL', 'https://user:pass@fcm.googleapis.com/fcm/send/abc'],
    ['a user name only', 'https://fcm.googleapis.com@evil.example/fcm/send/abc'],
    ['a look-alike host', 'https://fcm.googleapis.com.evil.com/fcm/send/abc'],
    ['a look-alike suffix', 'https://evilpush.apple.com.example/x'],
    ['a host that only ends the same way', 'https://evil-push.apple.com/x'],
    ['a suffix with nothing before it', 'https://push.apple.com/x'],
    ['a trailing dot', 'https://fcm.googleapis.com./fcm/send/abc'],
    ['an IP address', 'https://127.0.0.1/push'],
    ['the host in the path', 'https://example.com/fcm.googleapis.com'],
    ['not a URL', 'fcm.googleapis.com/fcm/send/abc'],
    ['an empty string', ''],
    ['an endpoint over 1024 characters', `https://fcm.googleapis.com/${'a'.repeat(1024)}`],
  ])('refuses %s', (_why, endpoint) => {
    expect(isAllowedPushEndpoint(endpoint)).toBe(false);
  });
});

describe('subscription keys', () => {
  it('takes a 65-byte point that starts with 0x04 and a 16-byte secret', () => {
    expect(isPushPublicKey(generateVAPIDKeys().publicKey)).toBe(true);
    expect(isPushAuthSecret(randomBytes(16).toString('base64url'))).toBe(true);
  });

  it('refuses other lengths, padding, other alphabets and a compressed point', () => {
    expect(isPushPublicKey(randomBytes(64).toString('base64url'))).toBe(false);
    expect(isPushPublicKey(Buffer.concat([Buffer.from([2]), randomBytes(64)]).toString('base64url'))).toBe(false);
    expect(isPushPublicKey(`${generateVAPIDKeys().publicKey}=`)).toBe(false);
    expect(isPushAuthSecret(randomBytes(15).toString('base64url'))).toBe(false);
    expect(isPushAuthSecret(randomBytes(16).toString('base64'))).toBe(false);
    expect(isPushAuthSecret('')).toBe(false);
  });
});

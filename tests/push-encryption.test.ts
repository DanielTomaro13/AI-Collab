import crypto from 'node:crypto';
import { expect, it } from 'vitest';
import * as webpush from 'web-push';

/** What a phone does with a notification (RFC 8291), written without the library under test. */
function readOnPhone(body: Buffer, phone: crypto.ECDH, auth: Buffer): string {
  const salt = body.subarray(0, 16);
  const keyLength = body.readUInt8(20);
  const senderKey = body.subarray(21, 21 + keyLength);
  const sealed = body.subarray(21 + keyLength);
  const derive = (key: Buffer, saltBytes: Buffer, info: Buffer, length: number) =>
    Buffer.from(crypto.hkdfSync('sha256', key, saltBytes, info, length));
  const info = Buffer.concat([Buffer.from('WebPush: info\0'), phone.getPublicKey(), senderKey]);
  const secret = derive(phone.computeSecret(senderKey), auth, info, 32);
  const key = derive(secret, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = derive(secret, salt, Buffer.from('Content-Encoding: nonce\0'), 12);
  const decipher = crypto.createDecipheriv('aes-128-gcm', key, nonce);
  decipher.setAuthTag(sealed.subarray(-16));
  const text = Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()]);
  return text.subarray(0, text.lastIndexOf(2)).toString('utf8');
}

it('seals a notification so that only the phone can read it, and signs it with our key', () => {
  const phone = crypto.createECDH('prime256v1');
  phone.generateKeys();
  const auth = crypto.randomBytes(16);
  const own = webpush.generateVAPIDKeys();
  webpush.setVapidDetails('mailto:owner@example.com', own.publicKey, own.privateKey);

  const message = JSON.stringify({ title: 'Your answer is ready ✓' });
  const request = webpush.generateRequestDetails(
    {
      endpoint: 'https://push.example.com/send/abc?x=1',
      keys: { p256dh: phone.getPublicKey('base64url'), auth: auth.toString('base64url') },
    },
    message,
    { TTL: 300 },
  );

  expect(request.endpoint).toBe('https://push.example.com/send/abc?x=1');
  expect(request.headers).toMatchObject({ TTL: 300, 'Content-Encoding': 'aes128gcm' });
  expect(request.body.toString('utf8')).not.toContain('answer');
  expect(readOnPhone(request.body, phone, auth)).toBe(message);

  const [, token = '', publicKey] = /^vapid t=([^,]+), k=(.+)$/.exec(String(request.headers.Authorization)) ?? [];
  expect(publicKey).toBe(own.publicKey);
  const [head, claims = '', signature = ''] = token.split('.');
  expect(JSON.parse(Buffer.from(claims, 'base64url').toString('utf8'))).toMatchObject({
    aud: 'https://push.example.com',
    sub: 'mailto:owner@example.com',
  });
  const point = Buffer.from(own.publicKey, 'base64url');
  const key = crypto.createPublicKey({
    format: 'jwk',
    key: {
      kty: 'EC',
      crv: 'P-256',
      x: point.subarray(1, 33).toString('base64url'),
      y: point.subarray(33).toString('base64url'),
    },
  });
  const signed = Buffer.from(`${head}.${claims}`);
  expect(
    crypto.verify('sha256', signed, { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url')),
  ).toBe(true);
});

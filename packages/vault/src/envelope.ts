/**
 * Envelope encryption for provider tokens.
 *
 * The plaintext token exists only transiently in memory during encrypt/decrypt.
 * At rest we persist ONLY the EncPayload (wrapped DEK + AES-GCM ciphertext), so
 * a stolen database is useless without the KMS credential — the core security
 * guarantee. Proven by the vault tests.
 */

import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import type { KeyWrapper } from './key-wrapper';

export interface EncPayload {
  v: 1;
  keyVersion: string;
  wrappedDek: string;
  iv: string;
  tag: string;
  ciphertext: string;
}

export async function encryptToken(wrapper: KeyWrapper, token: string): Promise<EncPayload> {
  const dek = randomBytes(32);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', dek, iv);
  const ciphertext = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  const wrappedDek = await wrapper.wrap(dek);
  return {
    v: 1,
    keyVersion: wrapper.keyVersion,
    wrappedDek,
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  };
}

export async function decryptToken(wrapper: KeyWrapper, payload: EncPayload): Promise<string> {
  const dek = await wrapper.unwrap(payload.wrappedDek);
  // `authTagLength: 16` makes the decipher reject any tag shorter than the one
  // `encryptToken` writes. Without it Node accepts GCM tags from 96 to 128 bits,
  // and a forged 12-byte tag is 2^32 times easier to land than a 16-byte one.
  // Every tag this module has ever produced is 16 bytes, so nothing legitimate
  // changes; only the forgery budget does.
  const decipher = createDecipheriv('aes-256-gcm', dek, Buffer.from(payload.iv, 'base64'), {
    authTagLength: 16,
  });
  decipher.setAuthTag(Buffer.from(payload.tag, 'base64'));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(payload.ciphertext, 'base64')),
    decipher.final(),
  ]);
  return plaintext.toString('utf8');
}

/**
 * Envelope encryption for provider tokens.
 *
 * The plaintext token exists only transiently in memory during encrypt/decrypt.
 * At rest we persist ONLY the EncPayload (wrapped DEK + AES-GCM ciphertext), so
 * a stolen database is useless without the KMS credential — the core security
 * guarantee. Proven by the vault tests.
 *
 * Each ciphertext is also bound to the row and field it was written for (see
 * `TokenBinding`). Without that, someone who can write to the database but has
 * no key could copy one person's encrypted token into their own row, and Roster
 * would decrypt it and act with it on their behalf. Bound, it fails to decrypt
 * anywhere but where it was written.
 */

import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import type { KeyWrapper } from './key-wrapper';

/**
 * `v: 1` payloads carry no binding: they were written before it existed and
 * are still read, without one. Each is replaced by a `v: 2` payload the next
 * time its account refreshes or reconnects, so they age out with no migration.
 * A `v: 2` payload cannot be passed off as `v: 1`: its tag covers the binding,
 * and does not verify without it.
 */
export interface EncPayload {
  v: 1 | 2;
  keyVersion: string;
  wrappedDek: string;
  iv: string;
  tag: string;
  ciphertext: string;
}

/** Which stored token a ciphertext is: the account it belongs to, and which of its two tokens. */
export interface TokenBinding {
  ownerId: string;
  provider: string;
  providerAccountId: string;
  field: 'access' | 'refresh';
}

/** The binding for one of an account's tokens. Takes a stored account or a claimed record. */
export function tokenBinding(
  account: { ownerId: string; provider: string; providerAccountId: string },
  field: TokenBinding['field'],
): TokenBinding {
  return {
    ownerId: account.ownerId,
    provider: account.provider,
    providerAccountId: account.providerAccountId,
    field,
  };
}

/**
 * The AES-GCM additional data for a binding. A JSON array, so no value can
 * contain a separator that makes two different bindings read the same.
 */
function additionalData(binding: TokenBinding): Buffer {
  return Buffer.from(
    JSON.stringify([
      'roster:token:v2',
      binding.ownerId,
      binding.provider,
      binding.providerAccountId,
      binding.field,
    ]),
    'utf8',
  );
}

export async function encryptToken(
  wrapper: KeyWrapper,
  token: string,
  binding: TokenBinding,
): Promise<EncPayload> {
  const dek = randomBytes(32);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', dek, iv);
  cipher.setAAD(additionalData(binding));
  const ciphertext = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  const wrappedDek = await wrapper.wrap(dek);
  return {
    v: 2,
    keyVersion: wrapper.keyVersion,
    wrappedDek,
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  };
}

export async function decryptToken(
  wrapper: KeyWrapper,
  payload: EncPayload,
  binding: TokenBinding,
): Promise<string> {
  if (payload.v !== 1 && payload.v !== 2) {
    throw new Error(`Unsupported token payload version: ${String(payload.v)}`);
  }
  const dek = await wrapper.unwrap(payload.wrappedDek);
  // `authTagLength: 16` makes the decipher reject any tag shorter than the one
  // `encryptToken` writes. Without it Node accepts GCM tags from 96 to 128 bits,
  // and a forged 12-byte tag is 2^32 times easier to land than a 16-byte one.
  // Every tag this module has ever produced is 16 bytes, so nothing legitimate
  // changes; only the forgery budget does.
  const decipher = createDecipheriv('aes-256-gcm', dek, Buffer.from(payload.iv, 'base64'), {
    authTagLength: 16,
  });
  if (payload.v === 2) decipher.setAAD(additionalData(binding));
  decipher.setAuthTag(Buffer.from(payload.tag, 'base64'));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(payload.ciphertext, 'base64')),
    decipher.final(),
  ]);
  return plaintext.toString('utf8');
}

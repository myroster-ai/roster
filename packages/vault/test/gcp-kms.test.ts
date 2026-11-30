/**
 * Cases the contract suite cannot run against a real key.
 *
 * Two kinds: rotation and version-disabling, which mutate the key and must never
 * be done to a production one; and a KMS that misbehaves, which is built from
 * purpose-made stubs rather than knobs on FakeKms — a double with a "corrupt the
 * response" switch stops being a model of the real thing.
 */

import { describe, it, expect } from 'vitest';
import { randomBytes } from 'node:crypto';
import { FakeKms } from '@roster/testkit';
import {
  GcpKmsKeyWrapper,
  KmsError,
  assertCryptoKeyName,
  crc32c,
  formatWrappedDek,
  keyVersionOfWrappedDek,
  parseWrappedDek,
  isVersionOf,
  type KmsCryptoClient,
} from '../src/index';

const KEY = 'projects/example-project/locations/global/keyRings/roster/cryptoKeys/vault';

async function wrapperOver(
  client: KmsCryptoClient,
  cryptoKeyName = KEY,
): Promise<GcpKmsKeyWrapper> {
  return GcpKmsKeyWrapper.create({ client, cryptoKeyName });
}

describe('key rotation', () => {
  it('keeps reading rows wrapped under an older version', async () => {
    // The guarantee that makes rotation safe: symmetric decrypt is addressed to
    // the KEY, so KMS picks the version the ciphertext was made with.
    const kms = new FakeKms(KEY);
    const wrapper = await wrapperOver(kms);
    const dek = randomBytes(32);
    const old = await wrapper.wrap(dek);
    expect(keyVersionOfWrappedDek(old)).toBe(`${KEY}/cryptoKeyVersions/1`);

    kms.rotate();

    expect(await wrapper.unwrap(old)).toEqual(dek);
  });

  it('wraps new rows under the new primary version after a rotation', async () => {
    const kms = new FakeKms(KEY);
    const wrapper = await wrapperOver(kms);
    kms.rotate();

    const fresh = await wrapper.wrap(randomBytes(32));
    expect(keyVersionOfWrappedDek(fresh)).toBe(`${KEY}/cryptoKeyVersions/2`);
    // The advisory field still names the version seen at startup. Documented,
    // and harmless precisely because unwrap reads the blob instead.
    expect(wrapper.keyVersion).toBe(`${KEY}/cryptoKeyVersions/1`);
  });

  it('names the version when it has been disabled, instead of failing opaquely', async () => {
    const kms = new FakeKms(KEY);
    const wrapper = await wrapperOver(kms);
    const wrapped = await wrapper.wrap(randomBytes(32));
    kms.rotate();
    kms.disableVersion(1);

    // Not "silently fails" and not an unattributed FAILED_PRECONDITION: the
    // message has to be enough to know which version to re-enable.
    const err = await wrapper.unwrap(wrapped).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(KmsError);
    expect((err as Error).message).toContain(`${KEY}/cryptoKeyVersions/1`);
    expect((err as Error).message).toMatch(/disabled or destroyed/);
  });

  it('still reads rows on the surviving version after one is disabled', async () => {
    const kms = new FakeKms(KEY);
    const wrapper = await wrapperOver(kms);
    const stale = await wrapper.wrap(randomBytes(32));
    kms.rotate();
    const dek = randomBytes(32);
    const fresh = await wrapper.wrap(dek);
    kms.disableVersion(1);

    await expect(wrapper.unwrap(stale)).rejects.toThrow(KmsError);
    expect(await wrapper.unwrap(fresh)).toEqual(dek);
  });
});

describe('startup probe', () => {
  it('refuses to build a wrapper when decrypt is not permitted', async () => {
    // The realistic half-configured case: the service account can encrypt but
    // was never granted decrypt. Without a probe this boots clean and fails
    // later, on the first read of a real token.
    const kms = new FakeKms(KEY);
    const encryptOnly: KmsCryptoClient = {
      encrypt: (req) => kms.encrypt(req),
      decrypt: () =>
        Promise.reject(new Error('PERMISSION_DENIED: cloudkms.cryptoKeyVersions.useToDecrypt')),
    };
    await expect(wrapperOver(encryptOnly)).rejects.toThrow(/PERMISSION_DENIED/);
  });

  it('refuses when the key round-trips to different bytes', async () => {
    const kms = new FakeKms(KEY);
    const liar: KmsCryptoClient = {
      encrypt: (req) => kms.encrypt(req),
      decrypt: async () => {
        const wrong = randomBytes(32);
        return [
          { plaintext: wrong, plaintextCrc32c: { value: crc32c(wrong) } },
          undefined,
          undefined,
        ];
      },
    };
    await expect(wrapperOver(liar)).rejects.toThrow(/round-tripped to different bytes/);
  });

  it('rejects a malformed key name before dialling anything', async () => {
    let called = false;
    const never: KmsCryptoClient = {
      encrypt: async () => {
        called = true;
        throw new Error('should not be reached');
      },
      decrypt: async () => {
        called = true;
        throw new Error('should not be reached');
      },
    };
    await expect(wrapperOver(never, 'roster-vault-key')).rejects.toThrow(
      /not a Cloud KMS CryptoKey resource name/,
    );
    expect(called).toBe(false);
  });
});

describe('response integrity', () => {
  it('refuses to store a DEK whose checksum KMS did not verify', async () => {
    const kms = new FakeKms(KEY);
    // Same responses, minus the confirmation that KMS received what we sent.
    // Without this check the wrapped blob could be for bytes we do not hold.
    const unverified: KmsCryptoClient = {
      encrypt: async (req) => {
        const [res] = await kms.encrypt(req);
        return [{ ...res, verifiedPlaintextCrc32c: false }, undefined, undefined];
      },
      decrypt: (req) => kms.decrypt(req),
    };
    await expect(wrapperOver(unverified)).rejects.toThrow(/did not verify the plaintext checksum/);
  });

  it('rejects a corrupted ciphertext in the encrypt response', async () => {
    const kms = new FakeKms(KEY);
    const corrupting: KmsCryptoClient = {
      encrypt: async (req) => {
        const [res] = await kms.encrypt(req);
        const bytes = Buffer.from(res.ciphertext as Uint8Array);
        bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 0xff;
        // Checksum left as computed for the ORIGINAL bytes — exactly what
        // corruption in transit looks like.
        return [{ ...res, ciphertext: bytes }, undefined, undefined];
      },
      decrypt: (req) => kms.decrypt(req),
    };
    await expect(wrapperOver(corrupting)).rejects.toThrow(/encrypt response failed its checksum/);
  });

  it('rejects a corrupted plaintext in the decrypt response', async () => {
    const kms = new FakeKms(KEY);
    const corrupting: KmsCryptoClient = {
      encrypt: (req) => kms.encrypt(req),
      decrypt: async (req) => {
        const [res] = await kms.decrypt(req);
        const bytes = Buffer.from(res.plaintext as Uint8Array);
        bytes[0] = bytes[0]! ^ 0xff;
        return [{ ...res, plaintext: bytes }, undefined, undefined];
      },
    };
    await expect(wrapperOver(corrupting)).rejects.toThrow(/decrypt response failed its checksum/);
  });

  it('rejects an encrypt response naming a version of another key', async () => {
    const kms = new FakeKms(KEY);
    const misdirecting: KmsCryptoClient = {
      encrypt: async (req) => {
        const [res] = await kms.encrypt(req);
        return [
          {
            ...res,
            name: 'projects/x/locations/global/keyRings/y/cryptoKeys/z/cryptoKeyVersions/1',
          },
          undefined,
          undefined,
        ];
      },
      decrypt: (req) => kms.decrypt(req),
    };
    await expect(wrapperOver(misdirecting)).rejects.toThrow(/not a version of the configured key/);
  });
});

describe('wrapped-DEK blob format', () => {
  it('round-trips through format and parse', () => {
    const version = `${KEY}/cryptoKeyVersions/7`;
    const ciphertext = randomBytes(48);
    const parsed = parseWrappedDek(formatWrappedDek(version, ciphertext));
    expect(parsed.keyVersion).toBe(version);
    expect(parsed.ciphertext).toEqual(ciphertext);
  });

  it('rejects an unknown format version rather than guessing', () => {
    expect(() => parseWrappedDek(`gcpkms:99:${KEY}/cryptoKeyVersions/1:AAAA`)).toThrow(
      /Unsupported wrapped-DEK format version "99"/,
    );
  });

  it('rejects blobs with the wrong field count', () => {
    expect(() => parseWrappedDek('gcpkms:1:too-few')).toThrow(KmsError);
    expect(() => parseWrappedDek('')).toThrow(KmsError);
  });

  it('matches versions only against their own key', () => {
    expect(isVersionOf(KEY, `${KEY}/cryptoKeyVersions/1`)).toBe(true);
    expect(isVersionOf(KEY, `${KEY}/cryptoKeyVersions/12`)).toBe(true);
    // The key itself is not one of its versions.
    expect(isVersionOf(KEY, KEY)).toBe(false);
    // Non-numeric, and a near-miss key name that shares a prefix.
    expect(isVersionOf(KEY, `${KEY}/cryptoKeyVersions/latest`)).toBe(false);
    expect(isVersionOf(KEY, `${KEY}-other/cryptoKeyVersions/1`)).toBe(false);
  });
});

/**
 * GCP still carries legacy DOMAIN-SCOPED project ids — `example.com:project` —
 * and `assertCryptoKeyName` accepts them, because its segments exclude only `/`
 * and whitespace.
 *
 * That combination was silent and total. The startup probe passes (it never
 * touches the blob format), `wrap` succeeds, tokens get stored, and then every
 * read fails forever claiming the row came from LocalKeyWrapper. A rejected
 * config would have been survivable; writing rows nothing can ever decrypt is
 * not. These run the whole path rather than the parser alone, because the
 * parser is exactly where the wrong assumption lived.
 */
describe('domain-scoped project ids (legacy GCP)', () => {
  const DOMAIN_KEY =
    'projects/example.com:roster/locations/global/keyRings/roster/cryptoKeys/vault';

  it('is accepted by the name validator, so the rest must cope', () => {
    expect(assertCryptoKeyName(DOMAIN_KEY)).toBe(DOMAIN_KEY);
  });

  it('round-trips a DEK end to end', async () => {
    const kms = new FakeKms(DOMAIN_KEY);
    const wrapper = await GcpKmsKeyWrapper.create({ client: kms, cryptoKeyName: DOMAIN_KEY });
    const dek = randomBytes(32);
    expect(await wrapper.unwrap(await wrapper.wrap(dek))).toEqual(dek);
  });

  it('recovers the full key version, colons and all', async () => {
    const kms = new FakeKms(DOMAIN_KEY);
    const wrapper = await GcpKmsKeyWrapper.create({ client: kms, cryptoKeyName: DOMAIN_KEY });
    const wrapped = await wrapper.wrap(randomBytes(32));
    // Five colon-separated fields, not four: the project id contributes one.
    expect(wrapped.split(':')).toHaveLength(5);
    expect(parseWrappedDek(wrapped).keyVersion).toBe(`${DOMAIN_KEY}/cryptoKeyVersions/1`);
  });

  it('still rejects a LocalKeyWrapper blob rather than mis-parsing it', () => {
    // The permissive length check must not swallow the case it was written for.
    expect(() => parseWrappedDek(randomBytes(32).toString('base64'))).toThrow(/LocalKeyWrapper/);
  });

  it('keeps reading rows wrapped under an older version after rotation', async () => {
    const kms = new FakeKms(DOMAIN_KEY);
    const wrapper = await GcpKmsKeyWrapper.create({ client: kms, cryptoKeyName: DOMAIN_KEY });
    const dek = randomBytes(32);
    const old = await wrapper.wrap(dek);
    kms.rotate();
    expect(await wrapper.unwrap(old)).toEqual(dek);
  });
});

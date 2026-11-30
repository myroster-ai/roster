/**
 * One contract, both KMS implementations.
 *
 * The same suite runs against the in-process `FakeKms` and, when
 * ROSTER_TEST_KMS_KEY is set, against real Google Cloud KMS. Only behaviour BOTH
 * can satisfy lives here — rotation and disabled-version cases need to mutate
 * the key, which no test may do to a real one, so they live in gcp-kms.test.ts
 * against the fake alone.
 *
 * Unlike the Postgres contract suite this does NOT fail in CI when the live
 * variable is unset: CI has no Google Cloud credentials and cannot be given them
 * by this repo. So a green CI run proves the wrapper's logic and proves NOTHING
 * about Google's API shape. That is a real gap, not a resolved one — the warning
 * below is the only thing standing in for it until someone runs:
 *
 *   ROSTER_TEST_KMS_KEY=projects/<p>/locations/<l>/keyRings/<r>/cryptoKeys/<k> \
 *     pnpm vitest run packages/vault
 *
 * Credentials come from Application Default Credentials, or from
 * ROSTER_TEST_KMS_CREDENTIALS holding the service-account JSON inline.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { randomBytes } from 'node:crypto';
import { FakeKms } from '@roster/testkit';
import {
  GcpKmsKeyWrapper,
  createGcpKmsKeyWrapper,
  formatWrappedDek,
  keyVersionOfWrappedDek,
  isVersionOf,
  LocalKeyWrapper,
  encryptToken,
  decryptToken,
  tokenBinding,
  KmsError,
} from '../src/index';

const LIVE_KEY = process.env.ROSTER_TEST_KMS_KEY?.trim();

if (!LIVE_KEY) {
  // eslint-disable-next-line no-console
  console.warn(
    '[contract] ROSTER_TEST_KMS_KEY unset — real Google Cloud KMS NOT verified ' +
      '(only the in-process FakeKms ran)',
  );
}

interface Impl {
  name: string;
  /** The CryptoKey the wrapper is configured with. */
  cryptoKeyName: string;
  create: () => Promise<GcpKmsKeyWrapper>;
}

const fakeImpl: Impl = (() => {
  const fake = new FakeKms();
  return {
    name: 'FakeKms',
    cryptoKeyName: fake.cryptoKeyName,
    create: () => GcpKmsKeyWrapper.create({ client: fake, cryptoKeyName: fake.cryptoKeyName }),
  };
})();

const liveImpl: Impl = {
  name: 'Google Cloud KMS (live)',
  cryptoKeyName: LIVE_KEY as string,
  create: () =>
    createGcpKmsKeyWrapper({
      cryptoKeyName: LIVE_KEY as string,
      credentialsJson: process.env.ROSTER_TEST_KMS_CREDENTIALS?.trim(),
    }),
};

const impls: Impl[] = [fakeImpl, ...(LIVE_KEY ? [liveImpl] : [])];

const SECRET = 'refresh-token-1//abcDEF_gmail_acme';

for (const impl of impls) {
  describe(`GcpKmsKeyWrapper contract — ${impl.name}`, () => {
    let wrapper: GcpKmsKeyWrapper;

    // Generous: a live KMS round trip crosses the network twice before the
    // wrapper even exists (the startup probe).
    beforeAll(async () => {
      wrapper = await impl.create();
    }, 30_000);

    it('reports a key version belonging to the configured key', () => {
      expect(isVersionOf(impl.cryptoKeyName, wrapper.keyVersion)).toBe(true);
    });

    it('round-trips a DEK', async () => {
      const dek = randomBytes(32);
      const wrapped = await wrapper.wrap(dek);
      expect(await wrapper.unwrap(wrapped)).toEqual(dek);
    });

    it('never exposes the DEK in the wrapped blob', async () => {
      const dek = randomBytes(32);
      const wrapped = await wrapper.wrap(dek);
      expect(wrapped).not.toContain(dek.toString('base64'));
      expect(wrapped).not.toContain(dek.toString('hex'));
    });

    it('produces a fresh blob every time, even for the same DEK', async () => {
      const dek = randomBytes(32);
      expect(await wrapper.wrap(dek)).not.toBe(await wrapper.wrap(dek));
    });

    it('records the wrapping version inside the blob', async () => {
      const wrapped = await wrapper.wrap(randomBytes(32));
      const recorded = keyVersionOfWrappedDek(wrapped);
      expect(isVersionOf(impl.cryptoKeyName, recorded)).toBe(true);
      expect(recorded).toBe(wrapper.keyVersion);
    });

    it('carries a real token through the envelope end to end', async () => {
      // The wrapper is only useful if the layer above it works: this is the
      // path a stored provider token actually takes.
      const binding = tokenBinding(
        { ownerId: 'owner-1', provider: 'linear', providerAccountId: 'user-1' },
        'access',
      );
      const payload = await encryptToken(wrapper, SECRET, binding);
      expect(JSON.stringify(payload)).not.toContain(SECRET);
      expect(payload.keyVersion).toBe(wrapper.keyVersion);
      expect(await decryptToken(wrapper, payload, binding)).toBe(SECRET);
    });

    it('refuses a DEK wrapped under a different key', async () => {
      // What a database restored from another environment looks like. Refused
      // by name, before any KMS call — no other key can read it.
      const foreign = formatWrappedDek(
        'projects/other/locations/global/keyRings/other/cryptoKeys/other/cryptoKeyVersions/1',
        Buffer.from('whatever'),
      );
      await expect(wrapper.unwrap(foreign)).rejects.toThrow(
        /does not belong to the configured key/,
      );
    });

    it('refuses a LocalKeyWrapper blob instead of failing obscurely', async () => {
      // The dev-database-in-production case. A bare base64 blob has no colons,
      // so it can never be mistaken for a KMS one.
      const local = await new LocalKeyWrapper(randomBytes(32).toString('base64')).wrap(
        randomBytes(32),
      );
      await expect(wrapper.unwrap(local)).rejects.toThrow(KmsError);
      await expect(wrapper.unwrap(local)).rejects.toThrow(/LocalKeyWrapper/);
    });

    it('rejects a tampered wrapped DEK', async () => {
      const wrapped = await wrapper.wrap(randomBytes(32));
      const keyVersion = keyVersionOfWrappedDek(wrapped);
      const ciphertext = Buffer.from(wrapped.split(':')[3] as string, 'base64');
      ciphertext[ciphertext.length - 1] = ciphertext[ciphertext.length - 1]! ^ 0xff;
      await expect(wrapper.unwrap(formatWrappedDek(keyVersion, ciphertext))).rejects.toThrow();
    });

    it('rejects a configured name that is a version rather than a key', async () => {
      // Symmetric encrypt always uses the primary version, so a version name is
      // never valid here — caught at construction, not on first token.
      await expect(
        GcpKmsKeyWrapper.create({
          client: new FakeKms(),
          cryptoKeyName: `${impl.cryptoKeyName}/cryptoKeyVersions/1`,
        }),
      ).rejects.toThrow(/not a Cloud KMS CryptoKey resource name/);
    });
  });
}

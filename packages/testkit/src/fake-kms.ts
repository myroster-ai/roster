/**
 * In-process stand-in for Cloud KMS.
 *
 * Deliberately a SIMULATOR, not an echo: each key version holds its own AES key,
 * so a ciphertext really cannot be read by the wrong version, and CRC32C is
 * verified the way KMS verifies it. That is what makes rotation and
 * disabled-version behaviour testable at all — but it also means a green run
 * against this proves the WRAPPER, never Google's API shape. The same contract
 * suite runs against real KMS when ROSTER_TEST_KMS_KEY is set; that run is the
 * one that validates this file.
 *
 * It has no failure-injection knobs on purpose. Tests that need a misbehaving
 * KMS build a two-line stub instead, so this double stays a faithful model of
 * the real thing rather than a menu of behaviours the real thing may not have.
 */

import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import { crc32c, type KmsCryptoClient } from '@roster/vault';

/** Mirrors the gRPC status a real client throws. */
export class FakeKmsError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

interface FakeVersion {
  key: Buffer;
  enabled: boolean;
}

export class FakeKms implements KmsCryptoClient {
  private readonly versions = new Map<number, FakeVersion>();
  private primaryVersion = 1;
  /** Every encrypt/decrypt seen, so tests can assert what reached the wire. */
  readonly calls: string[] = [];

  constructor(
    readonly cryptoKeyName = 'projects/example-project/locations/global/keyRings/roster/cryptoKeys/vault',
  ) {
    this.versions.set(1, { key: randomBytes(32), enabled: true });
  }

  versionName(n: number = this.primaryVersion): string {
    return `${this.cryptoKeyName}/cryptoKeyVersions/${n}`;
  }

  /** Add a version and make it primary, as `gcloud kms keys versions create` does. */
  rotate(): string {
    this.primaryVersion += 1;
    this.versions.set(this.primaryVersion, { key: randomBytes(32), enabled: true });
    return this.versionName();
  }

  /** Disable a version — the state that makes older rows unreadable. */
  disableVersion(n: number): void {
    const version = this.versions.get(n);
    if (!version) throw new FakeKmsError('NOT_FOUND', `no version ${n}`);
    version.enabled = false;
  }

  private assertOurKey(name: string | null | undefined): void {
    if (name !== this.cryptoKeyName) {
      throw new FakeKmsError(
        'NOT_FOUND',
        `${name ?? '(unset)'} is not this fake's key (${this.cryptoKeyName})`,
      );
    }
  }

  private static bytes(value: Uint8Array | Buffer | string | null | undefined): Buffer {
    if (value == null) throw new FakeKmsError('INVALID_ARGUMENT', 'missing bytes');
    return typeof value === 'string' ? Buffer.from(value, 'base64') : Buffer.from(value);
  }

  async encrypt(
    request: Parameters<KmsCryptoClient['encrypt']>[0],
  ): ReturnType<KmsCryptoClient['encrypt']> {
    this.assertOurKey(request.name);
    const plaintext = FakeKms.bytes(request.plaintext);
    this.calls.push(`encrypt:${plaintext.length}`);

    // KMS verifies a supplied checksum and reports whether it did.
    const supplied = request.plaintextCrc32c?.value;
    const verified = supplied != null && Number(String(supplied)) === crc32c(plaintext);
    if (supplied != null && !verified) {
      throw new FakeKmsError('INVALID_ARGUMENT', 'plaintext checksum mismatch');
    }

    const version = this.versions.get(this.primaryVersion) as FakeVersion;
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', version.key, iv);
    const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    // The version number rides along so decrypt can pick the right key, exactly
    // as KMS does from its own ciphertext metadata.
    const header = Buffer.alloc(4);
    header.writeUInt32BE(this.primaryVersion);
    const ciphertext = Buffer.concat([header, iv, cipher.getAuthTag(), body]);

    return [
      {
        name: this.versionName(),
        ciphertext,
        ciphertextCrc32c: { value: crc32c(ciphertext) },
        verifiedPlaintextCrc32c: verified,
      },
      undefined,
      undefined,
    ];
  }

  async decrypt(
    request: Parameters<KmsCryptoClient['decrypt']>[0],
  ): ReturnType<KmsCryptoClient['decrypt']> {
    this.assertOurKey(request.name);
    const ciphertext = FakeKms.bytes(request.ciphertext);
    this.calls.push(`decrypt:${ciphertext.length}`);

    const supplied = request.ciphertextCrc32c?.value;
    if (supplied != null && Number(String(supplied)) !== crc32c(ciphertext)) {
      throw new FakeKmsError('INVALID_ARGUMENT', 'ciphertext checksum mismatch');
    }

    const n = ciphertext.readUInt32BE(0);
    const version = this.versions.get(n);
    if (!version) throw new FakeKmsError('NOT_FOUND', `no version ${n}`);
    // What a destroyed or disabled version looks like from the caller's side.
    if (!version.enabled) {
      throw new FakeKmsError('FAILED_PRECONDITION', `version ${n} is not enabled`);
    }

    // Full-length tag only, as the real KMS and envelope.ts both insist.
    const decipher = createDecipheriv('aes-256-gcm', version.key, ciphertext.subarray(4, 16), {
      authTagLength: 16,
    });
    decipher.setAuthTag(ciphertext.subarray(16, 32));
    const plaintext = Buffer.concat([decipher.update(ciphertext.subarray(32)), decipher.final()]);

    return [
      {
        plaintext,
        plaintextCrc32c: { value: crc32c(plaintext) },
        usedPrimary: n === this.primaryVersion,
      },
      undefined,
      undefined,
    ];
  }
}

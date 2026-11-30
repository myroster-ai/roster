/**
 * Key wrapper port. Wraps/unwraps a per-row data-encryption-key (DEK).
 *
 * Two implementations: `LocalKeyWrapper` (a master key held by this process)
 * and the Cloud KMS wrapper in gcp-kms.ts (the key never leaves KMS).
 *
 * A token is NEVER encrypted directly by the wrapping key — a random DEK
 * encrypts the token, and only the DEK is wrapped. With KMS this keeps call
 * volume and cost flat, and lets one key protect any number of rows.
 */

import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';

export interface KeyWrapper {
  /** Identifier of the wrapping key/version, stored per row for rotation. */
  readonly keyVersion: string;
  wrap(dek: Buffer): Promise<string>;
  unwrap(wrapped: string): Promise<Buffer>;
}

/**
 * AES-256-GCM wrapper around a master key held in this process.
 *
 * This is what a self-hosted install uses by default (`ROSTER_MASTER_KEY`).
 * What it does and does not protect is worth stating exactly:
 *
 *  - A stolen DATABASE is useless on its own. Rows hold ciphertext, and the key
 *    is not in the database.
 *  - Someone who takes the database AND this process's environment can read
 *    every token. The key lives beside the service, so compromising the
 *    service is enough.
 *
 * The KMS wrapper closes that second case: the key never reaches this process,
 * and every use of it is a call KMS can log, rate-limit and revoke.
 */
export class LocalKeyWrapper implements KeyWrapper {
  readonly keyVersion = 'local:v1';
  private readonly master: Buffer;

  constructor(base64Master: string) {
    const key = Buffer.from(base64Master, 'base64');
    if (key.length !== 32) {
      throw new Error('LocalKeyWrapper requires a base64-encoded 32-byte master key');
    }
    this.master = key;
  }

  async wrap(dek: Buffer): Promise<string> {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.master, iv);
    const ct = Buffer.concat([cipher.update(dek), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), ct]).toString('base64');
  }

  async unwrap(wrapped: string): Promise<Buffer> {
    const raw = Buffer.from(wrapped, 'base64');
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(12, 28);
    const ct = raw.subarray(28);
    // Full-length tag only — see `decryptToken` in envelope.ts for why.
    const decipher = createDecipheriv('aes-256-gcm', this.master, iv, { authTagLength: 16 });
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]);
  }
}

export interface KeyWrapperConfig {
  provider: 'local' | 'kms';
  localMasterKeyBase64?: string;
  /** Full CryptoKey resource name (see gcp-kms.ts). Required for 'kms'. */
  kmsKeyName?: string;
  /** Inline service-account JSON; omit to use Application Default Credentials. */
  kmsCredentialsJson?: string;
}

/**
 * Build the configured wrapper.
 *
 * Async because the KMS wrapper proves its key works before it exists
 * — there is no way to hand back a usable KMS wrapper synchronously without
 * skipping that check. `@google-cloud/kms` is loaded only on the 'kms' branch,
 * so a local/dev process never pays for gRPC.
 */
export async function createKeyWrapper(config: KeyWrapperConfig): Promise<KeyWrapper> {
  if (config.provider === 'local') {
    if (!config.localMasterKeyBase64) {
      throw new Error('local key wrapper requires localMasterKeyBase64');
    }
    return new LocalKeyWrapper(config.localMasterKeyBase64);
  }
  if (!config.kmsKeyName) {
    throw new Error('kms key wrapper requires kmsKeyName');
  }
  const { createGcpKmsKeyWrapper } = await import('./gcp-kms');
  return createGcpKmsKeyWrapper({
    cryptoKeyName: config.kmsKeyName,
    credentialsJson: config.kmsCredentialsJson,
  });
}

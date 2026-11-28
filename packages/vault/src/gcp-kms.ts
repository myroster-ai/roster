/**
 * Google Cloud KMS key wrapper — the production `KeyWrapper`.
 *
 * Replaces `LocalKeyWrapper` for anything that persists. The envelope is
 * unchanged: a random per-row DEK encrypts the token, and only that 32-byte DEK
 * is sent to KMS. Token bytes never leave the process, KMS call volume stays
 * flat, and the "DB leak alone is useless" guarantee now rests on an IAM
 * credential instead of a master key sitting in an env var next to the database
 * URL — which was the whole point.
 *
 * Three decisions worth knowing before changing anything here:
 *
 * 1. **The wrapped blob carries its own key version.** `KeyWrapper.keyVersion`
 *    is a single readonly field read once per encrypt, so it cannot describe a
 *    key that rotates underneath a running process. Rather than lie in the
 *    `kms_key_version` column, each wrapped DEK is self-describing:
 *    `gcpkms:1:<version resource>:<base64 ciphertext>`. Unwrap therefore never
 *    depends on the column, and a rotation sweep can read the truth off the row
 *    itself (`keyVersionOfWrappedDek`).
 *
 * 2. **Rotation needs no re-wrap to keep reading.** Symmetric `decrypt` takes
 *    the CryptoKey name, not a version — KMS picks the version the ciphertext
 *    was made with. So a row wrapped under version 3 still unwraps after the key
 *    rotates to 4, for as long as 3 is ENABLED. It stops working if 3 is
 *    disabled or destroyed, and that case is caught and reported by version name
 *    rather than surfacing as an opaque FAILED_PRECONDITION.
 *
 * 3. **Checksums are not optional.** KMS verifies a CRC32C we supply and
 *    reports one for what it returns; if we don't check, a DEK corrupted in
 *    transit is wrapped happily and the row becomes permanently unreadable at
 *    some later date. Every call verifies both directions.
 *
 * No additional-authenticated-data is used, deliberately. `wrap(dek)` receives
 * no row context — no owner, no account — so any AAD available here would be a
 * process-wide constant, which binds a ciphertext to nothing an attacker who can
 * already write rows could not also change. It would add a permanent
 * compatibility constant for no gain.
 */

import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { protos } from '@google-cloud/kms';
import { crc32c } from './crc32c';
import type { KeyWrapper } from './key-wrapper';

type EncryptRequest = protos.google.cloud.kms.v1.IEncryptRequest;
type EncryptResponse = protos.google.cloud.kms.v1.IEncryptResponse;
type DecryptRequest = protos.google.cloud.kms.v1.IDecryptRequest;
type DecryptResponse = protos.google.cloud.kms.v1.IDecryptResponse;
type Int64Value = protos.google.protobuf.IInt64Value;

/** Anything wrong with the KMS configuration, the key, or a KMS response. */
export class KmsError extends Error {}

/**
 * The slice of `KeyManagementServiceClient` this wrapper uses.
 *
 * Narrow on purpose: it is the whole surface a test double has to imitate, and
 * it documents that Roster needs exactly two KMS operations — so the service
 * account needs exactly two permissions (see docs/configuration.md).
 */
export interface KmsCryptoClient {
  encrypt(request: EncryptRequest): Promise<[EncryptResponse, ...unknown[]]>;
  decrypt(request: DecryptRequest): Promise<[DecryptResponse, ...unknown[]]>;
}

export interface GcpKmsConfig {
  /** Full CryptoKey resource name — NOT a version. */
  cryptoKeyName: string;
  /**
   * Service-account JSON, inline. Many hosting platforms offer no filesystem to
   * mount a key file onto, so `GOOGLE_APPLICATION_CREDENTIALS` is not always an
   * option. Omit to use Application Default Credentials.
   */
  credentialsJson?: string;
}

/** How a `KmsCryptoClient` is obtained. Injected so tests need no cloud. */
export type KmsConnector = (config: GcpKmsConfig) => Promise<KmsCryptoClient>;

/** `projects/P/locations/L/keyRings/R/cryptoKeys/K` */
const CRYPTO_KEY_PATTERN =
  /^projects\/[^/\s]+\/locations\/[^/\s]+\/keyRings\/[^/\s]+\/cryptoKeys\/[^/\s]+$/;

const BLOB_PREFIX = 'gcpkms';
/** Bumped only if the blob layout changes; every existing row keeps its own. */
const BLOB_VERSION = '1';

/**
 * Validate a configured CryptoKey name, returning it trimmed.
 *
 * Checked before anything dials Google: a typo in this variable is the most
 * likely misconfiguration, and it should read as a config error rather than as
 * whatever the auth layer says when it cannot find a project.
 */
export function assertCryptoKeyName(name: string): string {
  const trimmed = name.trim();
  if (!CRYPTO_KEY_PATTERN.test(trimmed)) {
    throw new KmsError(
      `"${trimmed}" is not a Cloud KMS CryptoKey resource name. Expected ` +
        `projects/<project>/locations/<location>/keyRings/<ring>/cryptoKeys/<key> ` +
        `— note this is the KEY, not a cryptoKeyVersion: symmetric encrypt always ` +
        `uses the key's primary version.`,
    );
  }
  return trimmed;
}

/** Is `versionName` a version OF `cryptoKeyName`, rather than of some other key? */
export function isVersionOf(cryptoKeyName: string, versionName: string): boolean {
  return new RegExp(`^${escapeRegExp(cryptoKeyName)}/cryptoKeyVersions/\\d+$`).test(versionName);
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Read a protobuf Int64Value, which arrives as a number, a string, or a Long
 * depending on transport. `String()` covers all three (Long implements
 * toString); `Number()` alone yields NaN for a Long object.
 */
function readInt64(value: Int64Value | null | undefined): number | null {
  if (value == null || value.value == null) return null;
  const parsed = Number(String(value.value));
  return Number.isFinite(parsed) ? parsed : null;
}

/** Bytes from a protobuf `bytes` field, which is base64 over the REST transport. */
function readBytes(value: Uint8Array | Buffer | string | null | undefined): Buffer | null {
  if (value == null) return null;
  if (typeof value === 'string') return Buffer.from(value, 'base64');
  return Buffer.from(value);
}

/**
 * Wrap one DEK. Returns the version KMS actually used, which is the only
 * trustworthy source for it — the primary version can change between calls.
 */
async function kmsEncrypt(
  client: KmsCryptoClient,
  cryptoKeyName: string,
  plaintext: Buffer,
): Promise<{ versionName: string; ciphertext: Buffer }> {
  const [res] = await client.encrypt({
    name: cryptoKeyName,
    plaintext,
    plaintextCrc32c: { value: crc32c(plaintext) },
  });

  // `false` (or absent) means KMS did not confirm it received the DEK we sent.
  // Proceeding would persist a wrapped blob for bytes we do not hold.
  if (res.verifiedPlaintextCrc32c !== true) {
    throw new KmsError(
      'Cloud KMS did not verify the plaintext checksum on encrypt — the DEK may have ' +
        'been corrupted in transit. Refusing to store a DEK that may not be the one held.',
    );
  }

  const ciphertext = readBytes(res.ciphertext);
  if (!ciphertext || ciphertext.length === 0) {
    throw new KmsError('Cloud KMS returned an empty ciphertext on encrypt.');
  }

  const claimed = readInt64(res.ciphertextCrc32c);
  if (claimed === null || claimed !== crc32c(ciphertext)) {
    throw new KmsError(
      'Cloud KMS encrypt response failed its checksum — the wrapped DEK was corrupted ' +
        'in transit. Refusing to store it.',
    );
  }

  const versionName = res.name;
  if (!versionName) {
    throw new KmsError('Cloud KMS encrypt response named no key version.');
  }
  // A response naming a version of some other key means the request did not go
  // where we think it did; recording it would produce rows this wrapper then
  // refuses to unwrap.
  if (!isVersionOf(cryptoKeyName, versionName)) {
    throw new KmsError(
      `Cloud KMS encrypted under "${versionName}", which is not a version of the ` +
        `configured key "${cryptoKeyName}".`,
    );
  }

  return { versionName, ciphertext };
}

/** Unwrap one DEK. KMS selects the version from the ciphertext itself. */
async function kmsDecrypt(
  client: KmsCryptoClient,
  cryptoKeyName: string,
  ciphertext: Buffer,
): Promise<Buffer> {
  const [res] = await client.decrypt({
    name: cryptoKeyName,
    ciphertext,
    ciphertextCrc32c: { value: crc32c(ciphertext) },
  });

  const plaintext = readBytes(res.plaintext);
  if (!plaintext || plaintext.length === 0) {
    throw new KmsError('Cloud KMS returned an empty plaintext on decrypt.');
  }

  const claimed = readInt64(res.plaintextCrc32c);
  if (claimed === null || claimed !== crc32c(plaintext)) {
    throw new KmsError(
      'Cloud KMS decrypt response failed its checksum — the DEK was corrupted in ' +
        'transit. Refusing to decrypt a token with it.',
    );
  }

  return plaintext;
}

/** `gcpkms:1:<version resource>:<base64 ciphertext>` */
export function formatWrappedDek(versionName: string, ciphertext: Buffer): string {
  return [BLOB_PREFIX, BLOB_VERSION, versionName, ciphertext.toString('base64')].join(':');
}

/**
 * Split a wrapped DEK back into its parts.
 *
 * At LEAST four fields, not exactly four. An earlier version demanded exactly
 * four on the stated grounds that "neither a KMS resource name nor base64
 * contains a colon". The second half is true; the first is not. GCP still
 * carries legacy DOMAIN-SCOPED project ids of the form `example.com:project`,
 * and `CRYPTO_KEY_PATTERN` accepts them because its segments exclude only `/`
 * and whitespace.
 *
 * The failure that caused was quiet and total: the startup probe passes (it
 * never touches this format), `wrap` succeeds, tokens are stored — and then
 * every single read fails forever, reporting that the row came from
 * LocalKeyWrapper. A misconfiguration would have been survivable; silently
 * writing rows nothing can ever decrypt is not.
 *
 * So the key version is taken as everything BETWEEN the version field and the
 * final field, rejoined. Base64 genuinely cannot contain a colon, which is what
 * makes the last field unambiguous and this parse safe.
 *
 * The "different format" case still gets its own message: a `LocalKeyWrapper`
 * blob is bare base64 — a dev database pointed at production config — and
 * "invalid base64" would send someone hunting the wrong bug entirely.
 */
export function parseWrappedDek(wrapped: string): { keyVersion: string; ciphertext: Buffer } {
  const parts = wrapped.split(':');
  if (parts.length < 4 || parts[0] !== BLOB_PREFIX) {
    throw new KmsError(
      'This wrapped DEK was not produced by the Cloud KMS wrapper. Rows wrapped by ' +
        'LocalKeyWrapper (ROSTER_MASTER_KEY) cannot be unwrapped by KMS — they were encrypted ' +
        'with a local master key that KMS has never seen.',
    );
  }
  const version = parts[1] as string;
  const encoded = parts[parts.length - 1] as string;
  const keyVersion = parts.slice(2, -1).join(':');
  if (version !== BLOB_VERSION) {
    throw new KmsError(
      `Unsupported wrapped-DEK format version "${version}" (this build understands ` +
        `"${BLOB_VERSION}").`,
    );
  }
  if (!keyVersion) throw new KmsError('Wrapped DEK names no key version.');
  return { keyVersion, ciphertext: Buffer.from(encoded, 'base64') };
}

/**
 * The KMS key version a stored row was wrapped under.
 *
 * This — not the `kms_key_version` column — is authoritative, and is what a
 * rotation sweep should read to decide whether a row needs re-wrapping.
 */
export function keyVersionOfWrappedDek(wrapped: string): string {
  return parseWrappedDek(wrapped).keyVersion;
}

export class GcpKmsKeyWrapper implements KeyWrapper {
  /**
   * The primary version observed during the startup probe.
   *
   * Advisory only: it lands in `kms_key_version` for observability, and a key
   * rotated while the process is running makes it lag by a version. Nothing
   * reads it to decrypt — see the file header.
   */
  readonly keyVersion: string;

  private constructor(
    private readonly client: KmsCryptoClient,
    private readonly cryptoKeyName: string,
    keyVersion: string,
  ) {
    this.keyVersion = keyVersion;
  }

  /**
   * Connect and PROVE the key works before returning a wrapper.
   *
   * The probe is the point. A configured key name says nothing about whether the
   * credential exists, reaches Google, carries both permissions, or points at a
   * symmetric ENCRYPT_DECRYPT key — and a wrapper that fails on first use fails
   * at the moment a real token needs storing, after the process has already
   * reported itself healthy. One round trip at startup converts every one of
   * those into a refusal to boot.
   */
  static async create(opts: {
    client: KmsCryptoClient;
    cryptoKeyName: string;
  }): Promise<GcpKmsKeyWrapper> {
    const cryptoKeyName = assertCryptoKeyName(opts.cryptoKeyName);

    const probe = randomBytes(32);
    const { versionName, ciphertext } = await kmsEncrypt(opts.client, cryptoKeyName, probe);
    const recovered = await kmsDecrypt(opts.client, cryptoKeyName, ciphertext);

    // Length-check first: timingSafeEqual throws on a length mismatch, which
    // would surface as an unrelated-looking error.
    if (recovered.length !== probe.length || !timingSafeEqual(recovered, probe)) {
      throw new KmsError(
        `Cloud KMS startup probe round-tripped to different bytes under ` +
          `"${versionName}". Refusing to encrypt tokens with this key.`,
      );
    }

    return new GcpKmsKeyWrapper(opts.client, cryptoKeyName, versionName);
  }

  async wrap(dek: Buffer): Promise<string> {
    const { versionName, ciphertext } = await kmsEncrypt(this.client, this.cryptoKeyName, dek);
    return formatWrappedDek(versionName, ciphertext);
  }

  async unwrap(wrapped: string): Promise<Buffer> {
    const { keyVersion, ciphertext } = parseWrappedDek(wrapped);

    // Caught here rather than at KMS: decrypting with the configured key would
    // fail anyway, but with an error that names neither key. This is what a
    // restored-from-another-environment row, or a changed ROSTER_KMS_KEY, looks
    // like — and it is unrecoverable rather than retryable, so say so.
    if (!isVersionOf(this.cryptoKeyName, keyVersion)) {
      throw new KmsError(
        `This DEK was wrapped under "${keyVersion}", which does not belong to the ` +
          `configured key "${this.cryptoKeyName}". The original key is required to ` +
          `read it; no other key can.`,
      );
    }

    try {
      return await kmsDecrypt(this.client, this.cryptoKeyName, ciphertext);
    } catch (err) {
      if (err instanceof KmsError) throw err;
      // Naming the version is the whole value here: the usual cause is that
      // version being disabled or destroyed during rotation, and KMS reports
      // that as a bare FAILED_PRECONDITION with no indication of which one.
      const message = err instanceof Error ? err.message : String(err);
      throw new KmsError(
        `Cloud KMS could not unwrap a DEK wrapped under "${keyVersion}": ${message}. ` +
          `If that key version was disabled or destroyed, rows wrapped under it can ` +
          `no longer be decrypted — re-enable it to recover them.`,
      );
    }
  }
}

/**
 * Real client factory. The `@google-cloud/kms` import is dynamic so its gRPC and
 * protobuf dependencies stay out of the module graph of every process that only
 * ever uses `LocalKeyWrapper` — tests included.
 */
export const connectGcpKms: KmsConnector = async (config) => {
  const { KeyManagementServiceClient } = await import('@google-cloud/kms');
  if (!config.credentialsJson) {
    // Application Default Credentials: GOOGLE_APPLICATION_CREDENTIALS, gcloud
    // login, or an attached service account on GCP compute.
    return new KeyManagementServiceClient();
  }
  let credentials: { project_id?: string };
  try {
    credentials = JSON.parse(config.credentialsJson) as { project_id?: string };
  } catch {
    throw new KmsError(
      'ROSTER_KMS_CREDENTIALS is not valid JSON. It must hold the whole service-account ' +
        'key file, not a path to it.',
    );
  }
  return new KeyManagementServiceClient({ credentials, projectId: credentials.project_id });
};

/** Build the production wrapper: connect, then prove the key works. */
export async function createGcpKmsKeyWrapper(
  config: GcpKmsConfig,
  connect: KmsConnector = connectGcpKms,
): Promise<GcpKmsKeyWrapper> {
  // Validate before connecting, so a typo'd key name never costs a client, a
  // credential lookup, or a confusing auth error.
  const cryptoKeyName = assertCryptoKeyName(config.cryptoKeyName);
  const client = await connect({ ...config, cryptoKeyName });
  return GcpKmsKeyWrapper.create({ client, cryptoKeyName });
}

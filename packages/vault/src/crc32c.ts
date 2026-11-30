/**
 * CRC32C (Castagnoli) — the checksum Cloud KMS uses for request/response
 * integrity on encrypt and decrypt.
 *
 * Why this exists at all: KMS will verify a checksum we send and report one for
 * what it sends back, but ONLY if we compute them. Skipping that turns a
 * corrupted DEK into a row that stores and reads fine today and cannot be
 * decrypted later — the exact failure this vault is built to prevent. Node ships
 * no CRC32C (its zlib crc32 is the different, non-Castagnoli polynomial), and
 * pulling a native addon for 30 lines of table lookup is a worse trade.
 *
 * Reflected form of polynomial 0x1EDC6F41, i.e. 0x82F63B78.
 */

const TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let crc = i;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = crc & 1 ? 0x82f63b78 ^ (crc >>> 1) : crc >>> 1;
    }
    table[i] = crc >>> 0;
  }
  return table;
})();

/** Unsigned 32-bit CRC32C of `data`. */
export function crc32c(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) {
    // Non-null assertions: both indexes are provably in range (byte & 0xff, and
    // i < length), but `noUncheckedIndexedAccess` cannot see that.
    crc = TABLE[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

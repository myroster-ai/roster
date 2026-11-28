import { describe, it, expect } from 'vitest';
import { randomBytes } from 'node:crypto';
import { LocalKeyWrapper, encryptToken, decryptToken, type EncPayload } from '../src/index';

const master = () => randomBytes(32).toString('base64');
const SECRET = 'refresh-token-1//abcDEF_gmail_acme';

describe('envelope encryption', () => {
  it('round-trips a token', async () => {
    const w = new LocalKeyWrapper(master());
    const enc = await encryptToken(w, SECRET);
    expect(await decryptToken(w, enc)).toBe(SECRET);
  });

  it('DB-leak-useless: ciphertext never contains the plaintext token', async () => {
    const w = new LocalKeyWrapper(master());
    const enc = await encryptToken(w, SECRET);
    const serialized = JSON.stringify(enc);
    expect(serialized).not.toContain(SECRET);
    expect(serialized).not.toContain('refresh-token-1');
  });

  it('rejects tampered ciphertext (AES-GCM auth)', async () => {
    const w = new LocalKeyWrapper(master());
    const enc = await encryptToken(w, SECRET);
    const raw = Buffer.from(enc.ciphertext, 'base64');
    raw[0] = raw[0]! ^ 0xff;
    const tampered: EncPayload = { ...enc, ciphertext: raw.toString('base64') };
    await expect(decryptToken(w, tampered)).rejects.toThrow();
  });

  it('cannot decrypt with a different master key', async () => {
    const enc = await encryptToken(new LocalKeyWrapper(master()), SECRET);
    await expect(decryptToken(new LocalKeyWrapper(master()), enc)).rejects.toThrow();
  });

  it('rejects a master key of the wrong size', () => {
    expect(() => new LocalKeyWrapper(Buffer.from('short').toString('base64'))).toThrow();
  });
});

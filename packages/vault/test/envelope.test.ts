import { describe, it, expect } from 'vitest';
import { createCipheriv, randomBytes } from 'node:crypto';
import {
  LocalKeyWrapper,
  encryptToken,
  decryptToken,
  tokenBinding,
  type EncPayload,
  type KeyWrapper,
  type TokenBinding,
} from '../src/index';

const master = () => randomBytes(32).toString('base64');
const SECRET = 'refresh-token-1//abcDEF_gmail_acme';

const ACCOUNT = {
  ownerId: '11111111-1111-4111-8111-111111111111',
  provider: 'gmail',
  providerAccountId: 'user-1',
};
const BINDING: TokenBinding = tokenBinding(ACCOUNT, 'refresh');

/** A payload as written before tokens were bound to their row. */
async function legacyPayload(w: KeyWrapper, token: string): Promise<EncPayload> {
  const dek = randomBytes(32);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', dek, iv);
  const ciphertext = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  return {
    v: 1,
    keyVersion: w.keyVersion,
    wrappedDek: await w.wrap(dek),
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  };
}

describe('envelope encryption', () => {
  it('round-trips a token', async () => {
    const w = new LocalKeyWrapper(master());
    const enc = await encryptToken(w, SECRET, BINDING);
    expect(enc.v).toBe(2);
    expect(await decryptToken(w, enc, BINDING)).toBe(SECRET);
  });

  it('DB-leak-useless: ciphertext never contains the plaintext token', async () => {
    const w = new LocalKeyWrapper(master());
    const enc = await encryptToken(w, SECRET, BINDING);
    const serialized = JSON.stringify(enc);
    expect(serialized).not.toContain(SECRET);
    expect(serialized).not.toContain('refresh-token-1');
  });

  it('rejects tampered ciphertext (AES-GCM auth)', async () => {
    const w = new LocalKeyWrapper(master());
    const enc = await encryptToken(w, SECRET, BINDING);
    const raw = Buffer.from(enc.ciphertext, 'base64');
    raw[0] = raw[0]! ^ 0xff;
    const tampered: EncPayload = { ...enc, ciphertext: raw.toString('base64') };
    await expect(decryptToken(w, tampered, BINDING)).rejects.toThrow();
  });

  it('cannot decrypt with a different master key', async () => {
    const enc = await encryptToken(new LocalKeyWrapper(master()), SECRET, BINDING);
    await expect(decryptToken(new LocalKeyWrapper(master()), enc, BINDING)).rejects.toThrow();
  });

  it('rejects a master key of the wrong size', () => {
    expect(() => new LocalKeyWrapper(Buffer.from('short').toString('base64'))).toThrow();
  });
});

describe('a token is bound to the row and field it was written for', () => {
  /**
   * Someone who can write to the database but holds no key could otherwise
   * copy one person's encrypted token into their own row, and Roster would
   * decrypt it and use it for them.
   */
  it('does not decrypt for another owner, provider, account or field', async () => {
    const w = new LocalKeyWrapper(master());
    const enc = await encryptToken(w, SECRET, BINDING);
    const elsewhere: TokenBinding[] = [
      { ...BINDING, ownerId: '22222222-2222-4222-8222-222222222222' },
      { ...BINDING, provider: 'slack' },
      { ...BINDING, providerAccountId: 'user-2' },
      { ...BINDING, field: 'access' },
    ];
    for (const binding of elsewhere) {
      await expect(decryptToken(w, enc, binding), JSON.stringify(binding)).rejects.toThrow();
    }
  });

  it('cannot be read as an unbound payload by changing its version', async () => {
    const w = new LocalKeyWrapper(master());
    const enc = await encryptToken(w, SECRET, BINDING);
    await expect(decryptToken(w, { ...enc, v: 1 }, BINDING)).rejects.toThrow();
  });

  it('keeps the parts apart, so two different bindings never read the same', async () => {
    // A plain separator would let "a|b" + "c" collide with "a" + "b|c".
    const w = new LocalKeyWrapper(master());
    const one = { ...BINDING, provider: 'a|b', providerAccountId: 'c' };
    const two = { ...BINDING, provider: 'a', providerAccountId: 'b|c' };
    const enc = await encryptToken(w, SECRET, one);
    await expect(decryptToken(w, enc, two)).rejects.toThrow();
  });

  it('still reads a payload written before binding existed', async () => {
    // Rewritten bound the next time the account refreshes or reconnects.
    const w = new LocalKeyWrapper(master());
    expect(await decryptToken(w, await legacyPayload(w, SECRET), BINDING)).toBe(SECRET);
  });

  it('refuses a version it does not know', async () => {
    const w = new LocalKeyWrapper(master());
    const enc = await encryptToken(w, SECRET, BINDING);
    await expect(
      decryptToken(w, { ...enc, v: 3 } as unknown as EncPayload, BINDING),
    ).rejects.toThrow(/version/);
  });
});

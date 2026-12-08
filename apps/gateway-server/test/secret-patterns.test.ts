/**
 * Every bundled connector's secret patterns run together, on every line.
 *
 * Each connector's own redaction suite registers only its own patterns, so it
 * cannot see one connector's pattern masking part of another's token: a
 * labelled pattern that matched only the `<id>` before the first `:` of a
 * Notion token hid the prefix Notion's own pattern looks for, and the secret
 * parts after it went out in the clear. Whether that happened depended on the
 * order connectors were registered in, which nothing pins, so both orders are
 * checked here.
 *
 * The tokens are synthetic, in the shapes each connector's own suite documents.
 */

import { afterAll, describe, expect, it } from 'vitest';
import { redactSecrets, registerSecretPattern, resetSecretPatterns } from '@roster/redaction';
import { BUNDLED_CONNECTORS } from '../src/bundled-connectors.js';

const fill = (alphabet: string, n: number) =>
  Array.from({ length: n }, (_, i) => alphabet[(i * 7) % alphabet.length]).join('');
const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const B64URL = `${ALNUM}-_`;
const UUID = '3c1d2e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
const JWE_HEADER = Buffer.from('{"alg":"dir","enc":"A256GCM","kid":"1"}').toString('base64url');

/**
 * Per connector: its tokens, and whether they are masked only where labelled
 * as a refresh token (Craft's and Stacklist's are opaque runs that cannot be
 * told from data anywhere else).
 */
const TOKENS: Record<string, { tokens: string[]; labelledOnly?: boolean }> = {
  linear: {
    tokens: [
      'lin_api_0Aa1Bb2Cc3Dd4Ee5Ff6Gg7Hh8Ii9Jj0Kk1Ll2Mm',
      `${UUID}:AaA9AAaaAa99aAa-:aA99aaAAAAAaAA9A9aaaA_AaAAaa-99A`,
    ],
  },
  notion: { tokens: [`${UUID}:Kp2rTv_xZb4dFh6j:Lm8nPq0sUw_yAc2eGi4kMo6qSu8wYa0c`] },
  cloudflare: {
    tokens: ['0a1b2c3d4e5f60718293a4b5c6d7e8f9:Ab3dEf6hIj9lMn2p:Aa9_Bb8-Cc7Dd6Ee5Ff4Gg3Hh2Ii1Jj0K'],
  },
  clickup: {
    tokens: [`${JWE_HEADER}..${fill(B64URL, 16)}.${fill(B64URL, 359)}.${fill(B64URL, 22)}`],
  },
  gmail: {
    tokens: [
      'ya29.a0AfB_byC9xQ2vK-3LmN4pQrS5tUvW6xYz7AbCdEfGhIjKlMnOpQrStUvWxYz0123456789',
      '1//0gAbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_AbCdEfGhIj',
    ],
  },
  craft: { tokens: [fill(ALNUM, 180)], labelledOnly: true },
  stacklist: { tokens: [fill('abcdefghijklmnopqrstuvwxyz0123456789', 12)], labelledOnly: true },
};

/** Where a token turns up: a token response, an error body quoted in a log, a form body. */
const contexts = (token: string, labelledOnly: boolean) => [
  `{"access_token":"x","refresh_token":"${token}","expires_in":3600}`,
  `{"body":"{\\"refresh_token\\":\\"${token}\\"}"}`,
  `grant_type=refresh_token&refresh_token=${token}`,
  ...(labelledOnly ? [] : [`{"access_token":"${token}"}`, `upstream 401 for ${token}`]),
];

/** Every piece of the token long enough to matter, split where tokens have separators. */
const pieces = (token: string) => token.split(/[:.]|\/\//).filter((p) => p.length >= 8);

function registerAll(order: typeof BUNDLED_CONNECTORS) {
  resetSecretPatterns();
  for (const c of order) for (const p of c.secretPatterns ?? []) registerSecretPattern(p);
}

describe('bundled secret patterns, together', () => {
  afterAll(() => resetSecretPatterns());

  it('has tokens for every bundled connector that declares patterns', () => {
    const declaring = BUNDLED_CONNECTORS.filter((c) => (c.secretPatterns ?? []).length > 0).map(
      (c) => c.id,
    );
    expect(declaring.filter((id) => !(id in TOKENS))).toEqual([]);
  });

  for (const [name, order] of [
    ['in bundled order', [...BUNDLED_CONNECTORS]],
    ['in reverse order', [...BUNDLED_CONNECTORS].reverse()],
  ] as const) {
    it(`masks every piece of every token, ${name}`, () => {
      registerAll(order);
      for (const [id, { tokens, labelledOnly = false }] of Object.entries(TOKENS)) {
        for (const token of tokens) {
          for (const line of contexts(token, labelledOnly)) {
            const red = redactSecrets(line);
            for (const piece of pieces(token)) {
              expect(red, `${id}: ${line}`).not.toContain(piece);
            }
          }
        }
      }
    });
  }
});

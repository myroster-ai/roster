/**
 * Credentials for hand-registered OAuth clients.
 *
 * The properties worth protecting are about FAILURE, not success. A missing
 * client secret that surfaces on the first user's connect attempt is a broken
 * product with a green deploy, and a secret that reaches a log is a credential
 * leak from the module whose entire job is holding one.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { redactSecrets, resetSecretPatterns, scanForSecrets } from '@roster/redaction';
import {
  envPrefixFor,
  isStaticClientConfigured,
  MissingClientCredentialsError,
  readStaticClients,
} from '../src/static-clients';

afterEach(() => {
  // Registration is process-global; leaking a literal between tests would make
  // a later assertion pass for the wrong reason.
  resetSecretPatterns();
});

describe('envPrefixFor', () => {
  it('upper-cases the connector id', () => {
    expect(envPrefixFor('slack')).toBe('ROSTER_OAUTH_SLACK_');
  });

  it('replaces characters that cannot appear in an environment variable', () => {
    expect(envPrefixFor('google_mail')).toBe('ROSTER_OAUTH_GOOGLE_MAIL_');
    expect(envPrefixFor('a-b.c')).toBe('ROSTER_OAUTH_A_B_C_');
  });
});

/**
 * Whether a static connector should be registered at all.
 *
 * The distinction this draws is what keeps adding Gmail from taking down a
 * gateway that only runs Linear: `readStaticClients` refuses to boot without
 * credentials, so an unconditionally registered Gmail connector would stop
 * every deployment that has never heard of it.
 */
describe('isStaticClientConfigured', () => {
  it('is false when a deployment has never configured the provider', () => {
    // The case that matters: production today runs Linear alone and must keep
    // booting after this connector is merged.
    expect(isStaticClientConfigured({}, 'gmail')).toBe(false);
    expect(isStaticClientConfigured({ ROSTER_OAUTH_SLACK_CLIENT_ID: 'x' }, 'gmail')).toBe(false);
  });

  it('is true once both variables are set', () => {
    expect(
      isStaticClientConfigured(
        { ROSTER_OAUTH_GMAIL_CLIENT_ID: '1.apps', ROSTER_OAUTH_GMAIL_CLIENT_SECRET: 'GOCSPX-x' },
        'gmail',
      ),
    ).toBe(true);
  });

  it('is true when only ONE is set, so a half-configured provider fails loudly', () => {
    // Deliberately not "both present". Requiring both would turn a typo in the
    // secret's variable name into a connector that quietly vanishes, which is
    // the failure mode readStaticClients exists to prevent. Either one present
    // means intent, and readStaticClients then names the missing variable.
    expect(isStaticClientConfigured({ ROSTER_OAUTH_GMAIL_CLIENT_ID: '1.apps' }, 'gmail')).toBe(
      true,
    );
    expect(
      isStaticClientConfigured({ ROSTER_OAUTH_GMAIL_CLIENT_SECRET: 'GOCSPX-x' }, 'gmail'),
    ).toBe(true);
  });

  it('treats a blank or whitespace value as not configured', () => {
    // An empty variable is how a platform renders "unset" — it must not read as
    // intent, or every deployment that declares the key without a value breaks.
    expect(isStaticClientConfigured({ ROSTER_OAUTH_GMAIL_CLIENT_ID: '   ' }, 'gmail')).toBe(false);
  });

  it('hands a half-configured provider to readStaticClients, which names the gap', () => {
    // The two halves paired: presence says "register it", and reading it then
    // fails the boot with the exact variable to set.
    const env = { ROSTER_OAUTH_GMAIL_CLIENT_ID: '1.apps' };
    expect(isStaticClientConfigured(env, 'gmail')).toBe(true);
    expect(() => readStaticClients(env, ['gmail'])).toThrow(MissingClientCredentialsError);
    expect(() => readStaticClients(env, ['gmail'])).toThrow(/ROSTER_OAUTH_GMAIL_CLIENT_SECRET/);
  });
});

describe('readStaticClients', () => {
  const env = {
    ROSTER_OAUTH_SLACK_CLIENT_ID: '123.456',
    ROSTER_OAUTH_SLACK_CLIENT_SECRET: 'sh-secret-value',
  };

  it('reads credentials for a provider that needs them', () => {
    const clients = readStaticClients(env, ['slack']);
    expect(clients.get('slack')).toEqual({
      clientId: '123.456',
      clientSecret: 'sh-secret-value',
    });
  });

  it('returns empty when no connector declares static', () => {
    expect(readStaticClients(env, []).size).toBe(0);
  });

  it('throws naming BOTH missing variables, so one boot fixes both', () => {
    try {
      readStaticClients({}, ['slack']);
      expect.unreachable('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(MissingClientCredentialsError);
      const message = (err as Error).message;
      expect(message).toContain('ROSTER_OAUTH_SLACK_CLIENT_ID');
      expect(message).toContain('ROSTER_OAUTH_SLACK_CLIENT_SECRET');
    }
  });

  it('throws when only the secret is missing', () => {
    expect(() => readStaticClients({ ROSTER_OAUTH_SLACK_CLIENT_ID: 'x' }, ['slack'])).toThrow(
      /ROSTER_OAUTH_SLACK_CLIENT_SECRET/,
    );
  });

  it('treats whitespace-only as absent', () => {
    // A variable set to "" or " " in a dashboard reads as configured and is not.
    expect(() =>
      readStaticClients(
        { ROSTER_OAUTH_SLACK_CLIENT_ID: '123', ROSTER_OAUTH_SLACK_CLIENT_SECRET: '   ' },
        ['slack'],
      ),
    ).toThrow(MissingClientCredentialsError);
  });

  it('ignores configuration for a provider that does not need it', () => {
    // The reverse — deriving the provider list from what is configured — would
    // let a typo'd ROSTER_OAUTH_SLAK_CLIENT_ID sit there looking correct.
    const clients = readStaticClients({ ...env, ROSTER_OAUTH_TYPO_CLIENT_ID: 'x' }, ['slack']);
    expect([...clients.keys()]).toEqual(['slack']);
  });

  describe('redaction', () => {
    it('registers the literal secret so it can never reach a log', () => {
      // No built-in pattern matches a Slack client secret — 32 undistinguished
      // hex characters — so nothing but the literal would catch it.
      const secret = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6';
      readStaticClients(
        { ROSTER_OAUTH_SLACK_CLIENT_ID: '1.2', ROSTER_OAUTH_SLACK_CLIENT_SECRET: secret },
        ['slack'],
      );

      const line = `token exchange failed for client 1.2 with secret ${secret}`;
      expect(redactSecrets(line)).not.toContain(secret);
      expect(scanForSecrets(line).length).toBeGreaterThan(0);
    });

    it('escapes regex metacharacters rather than building a broken pattern', () => {
      // Google secrets contain '-' and real ones have contained '.' and '+'.
      // Unescaped, a secret like "a.c" would also redact "abc" — and worse, an
      // unbalanced bracket would throw while constructing the pattern, taking
      // the whole boot down.
      const secret = 'GOCSPX-a.b+c(d)[e]{f}|g^h$i*j?k';
      readStaticClients({ ROSTER_OAUTH_G_CLIENT_ID: 'x', ROSTER_OAUTH_G_CLIENT_SECRET: secret }, [
        'g',
      ]);

      expect(redactSecrets(`secret=${secret}`)).not.toContain(secret);
      // The literal must not have become a wildcard that eats unrelated text.
      expect(redactSecrets('GOCSPX-aXbXc')).toContain('GOCSPX-aXbXc');
    });
  });
});

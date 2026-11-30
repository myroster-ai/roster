/**
 * Slack connector contract.
 *
 * Like the Gmail suite, most of these assert an ABSENCE — a scope not
 * requested, a tool not exposed, a write not left ungated. Every dangerous
 * capability is one line away from being enabled here, and these are the tests
 * that fail when that line gets written casually.
 */

import { describe, expect, it } from 'vitest';
import { ConnectorRegistry, upstreamToolName, isIdTokenIdentity } from '@roster/connector-sdk';
import { slackConnector } from '../src/index';

/**
 * Read live 2026-08-25 with a real user token — Slack refuses an
 * unauthenticated `tools/list`, so re-probing needs one:
 * `UPSTREAM=https://mcp.slack.com/mcp TOKEN=xoxe.xoxp-… node
 * scripts/introspect-upstream.mjs`. Note the surface is scope-dependent: a
 * token with different scopes is served a different list.
 */
const UPSTREAM_TOOLS = [
  'slack_send_message',
  'slack_schedule_message',
  'slack_search_public',
  'slack_search_public_and_private',
  'slack_search_channels',
  'slack_search_users',
  'slack_read_channel',
  'slack_read_thread',
  'slack_read_user_profile',
  'slack_list_channel_members',
  'slack_send_message_draft',
];

/** The three the upstream marks as mutating (no destructiveHint — nothing deletes). */
const UPSTREAM_MUTATING = [
  'slack_send_message',
  'slack_schedule_message',
  'slack_send_message_draft',
];

/**
 * Value-swapped copy of a live 2026-08-25 `slack_read_user_profile`
 * (response_format: detailed) result, after the gateway's unwrapToolContent.
 * The labeled-line FORMAT is the load-bearing part; the values are invented.
 */
const PROFILE_FIXTURE = {
  result:
    'User ID: U0AAAAAAAAA\nUsername: sam\nDisplay Name: Sam\nReal Name: Sam Doe\n' +
    'Pronouns: \nTitle: \nEmail: sam@example.com\nOrganization Name: Example\n' +
    'Phone: \nStatus:  \nTimezone: Europe/Amsterdam\nAdmin: Yes\nOwner: No\nBot: No\nRestricted: No\n',
};

const upstream = slackConnector.tools.map(upstreamToolName);

describe('shape', () => {
  it('registers', () => {
    const r = new ConnectorRegistry();
    expect(() => r.register(slackConnector)).not.toThrow();
  });

  it('points at the live Slack MCP endpoint', () => {
    expect(slackConnector.upstream).toEqual({ kind: 'http', url: 'https://mcp.slack.com/mcp' });
  });

  it('declares a static client, because Slack offers no other option', () => {
    // No registration_endpoint; token endpoint advertises only
    // client_secret_post (probed live 2026-08-25).
    expect(slackConnector.clientRegistration).toBe('static');
  });

  it('declares rotating longevity, matching the live 12-hour grant', () => {
    // expires_in 43200 with a refresh token, observed on a real exchange.
    // Slack's refresh tokens are single-use, which is what `rotating` means.
    expect(slackConnector.tokenLongevity).toBe('rotating');
  });

  it('needs no upstream rename: Slack already prefixes its tools', () => {
    for (const t of slackConnector.tools) expect(upstreamToolName(t)).toBe(t.name);
  });
});

describe('tool surface', () => {
  it('forwards to tools that EXIST upstream', () => {
    // The Linear connector shipped with `create_issue`, which Linear does not
    // have. Nothing but a live probe caught it.
    for (const name of upstream) expect(UPSTREAM_TOOLS).toContain(name);
  });

  it('does NOT expose scheduled sends', () => {
    // A scheduled message is consent now, consequence unattended — the write
    // gate confirms at scheduling time and the effect lands up to 120 days
    // later when nobody is watching. Deliberately out of the first surface.
    expect(upstream).not.toContain('slack_schedule_message');
  });

  it('flags every upstream-mutating tool it exposes as mutates', () => {
    // The write gate keys off this flag. An unflagged write is an ungated one.
    for (const t of slackConnector.tools) {
      if (UPSTREAM_MUTATING.includes(upstreamToolName(t))) {
        expect(t.mutates, `${t.name} must be gated`).toBe(true);
      }
    }
  });

  it('gates nothing that only reads', () => {
    // Over-gating is not free either: a confirmation prompt on every search
    // trains people to click through the one that matters.
    for (const t of slackConnector.tools) {
      if (!UPSTREAM_MUTATING.includes(upstreamToolName(t))) {
        expect(t.mutates ?? false, `${t.name} must not be gated`).toBe(false);
      }
    }
  });

  it('exposes exactly two writes: draft and gated send', () => {
    const writes = slackConnector.tools.filter((t) => t.mutates).map((t) => t.name);
    expect(writes.sort()).toEqual(['slack_send_message', 'slack_send_message_draft']);
  });
});

describe('scopes', () => {
  it('requests exactly the declared set — nothing extra ever sneaks in', () => {
    expect([...(slackConnector.scopes ?? [])].sort()).toEqual(
      [
        'search:read.public',
        'search:read.private',
        'search:read.im',
        'search:read.mpim',
        'search:read.users',
        'search:read.files',
        'channels:history',
        'groups:history',
        'im:history',
        'mpim:history',
        'channels:read',
        'groups:read',
        'im:read',
        'mpim:read',
        'users:read',
        'users:read.email',
        'chat:write',
      ].sort(),
    );
  });

  it('never requests the legacy broad search scope', () => {
    // `search:read` is both wider than the granular set and on Slack's
    // prohibited list for Marketplace apps. Requesting it now would only have
    // to be walked back at listing time.
    expect(slackConnector.scopes).not.toContain('search:read');
  });

  it('requests no admin, no identity., and no bot scopes', () => {
    for (const s of slackConnector.scopes ?? []) {
      expect(s.startsWith('admin'), s).toBe(false);
      expect(s.startsWith('identity.'), s).toBe(false);
      expect(s.startsWith('bot'), s).toBe(false);
    }
  });
});

describe('identity', () => {
  it('is a tool identity calling the self-referential profile tool', () => {
    const id = slackConnector.identity;
    expect(id).toBeDefined();
    if (!id || isIdTokenIdentity(id)) throw new Error('expected a tool identity');
    expect(id.tool).toBe('slack_read_user_profile');
    // `detailed` is REQUIRED: the concise format omits the user id entirely.
    expect(id.args).toEqual({ response_format: 'detailed' });
  });

  it('extracts id, email and name from the labeled-line format', () => {
    const id = slackConnector.identity;
    if (!id || isIdTokenIdentity(id)) throw new Error('expected a tool identity');
    expect(id.extract(PROFILE_FIXTURE)).toEqual({
      providerAccountId: 'U0AAAAAAAAA',
      accountEmail: 'sam@example.com',
      label: 'Sam Doe',
    });
  });

  it('tolerates a missing email, because not every profile publishes one', () => {
    const id = slackConnector.identity;
    if (!id || isIdTokenIdentity(id)) throw new Error('expected a tool identity');
    const noEmail = { result: PROFILE_FIXTURE.result.replace(/^Email: .*$/m, 'Email: ') };
    expect(id.extract(noEmail).accountEmail).toBeNull();
    expect(id.extract(noEmail).providerAccountId).toBe('U0AAAAAAAAA');
  });

  it('REFUSES the concise format, which carries no user id', () => {
    // This is the failure mode the args pin down: concise returns a prose blob
    // ("sam (Sam)\nExample\n\nsam@example.com\n…") with nothing stable to key
    // an account on. Extract must throw, not invent an identity from prose.
    const id = slackConnector.identity;
    if (!id || isIdTokenIdentity(id)) throw new Error('expected a tool identity');
    expect(() =>
      id.extract({ result: 'sam (Sam)\nExample\n\nsam@example.com\nStatus:  \n' }),
    ).toThrow(/User ID/);
  });

  it('refuses transport shapes it does not understand', () => {
    const id = slackConnector.identity;
    if (!id || isIdTokenIdentity(id)) throw new Error('expected a tool identity');
    for (const bad of [null, undefined, 'User ID: U123', { result: 42 }, {}]) {
      expect(() => id.extract(bad), JSON.stringify(bad)).toThrow();
    }
  });
});

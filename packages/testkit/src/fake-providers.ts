/**
 * Fake OAuth providers emulating each kind of token longevity a connector can
 * declare. These prove the refresher's behavior without any real provider.
 */

import {
  AmbiguousRefreshError,
  type Clock,
  type ProviderClient,
  type RefreshResult,
} from '@roster/core-domain';

/** Slack/GitHub-classic: access token rotates, refresh token never changes/expires. */
export class StaticRefreshProvider implements ProviderClient {
  constructor(
    private readonly accessTtlMs: number,
    private readonly clock: Clock,
  ) {}
  async refresh(): Promise<RefreshResult> {
    return {
      accessToken: `at-${this.clock.now()}`,
      accessExpiresAt: this.clock.now() + this.accessTtlMs,
    };
  }
}

/**
 * Google-under-rotation / Atlassian / Zoom: each refresh CONSUMES the presented
 * refresh token and issues a new one. Presenting an already-used token fails
 * terminally — so the refresher MUST persist the rotated token every time.
 */
export class RotatingRefreshProvider implements ProviderClient {
  private current: string;
  private counter = 0;
  constructor(
    initialToken: string,
    private readonly accessTtlMs: number,
    private readonly refreshWindowMs: number | null,
    private readonly clock: Clock,
  ) {
    this.current = initialToken;
  }
  get currentToken(): string {
    return this.current;
  }
  async refresh(refreshToken: string): Promise<RefreshResult> {
    if (refreshToken !== this.current) {
      throw new Error('invalid_grant: refresh token already used or revoked');
    }
    this.counter += 1;
    this.current = `rt-${this.clock.now()}-${this.counter}`;
    return {
      accessToken: `at-${this.clock.now()}`,
      accessExpiresAt: this.clock.now() + this.accessTtlMs,
      refreshToken: this.current,
      refreshExpiresAt:
        this.refreshWindowMs === null ? null : this.clock.now() + this.refreshWindowMs,
    };
  }
}

/** Microsoft/Entra: refresh token stays the same but its inactivity window slides on use. */
export class SlidingRefreshProvider implements ProviderClient {
  private lastUsed: number;
  constructor(
    private readonly token: string,
    private readonly accessTtlMs: number,
    private readonly windowMs: number,
    private readonly clock: Clock,
  ) {
    this.lastUsed = clock.now();
  }
  async refresh(refreshToken: string): Promise<RefreshResult> {
    if (refreshToken !== this.token) throw new Error('invalid_grant');
    if (this.clock.now() > this.lastUsed + this.windowMs) {
      throw new Error('invalid_grant: refresh token expired (inactivity)');
    }
    this.lastUsed = this.clock.now();
    return {
      accessToken: `at-${this.clock.now()}`,
      accessExpiresAt: this.clock.now() + this.accessTtlMs,
    };
  }
}

/** Always throws the given message (use "invalid_grant" for terminal, "503 ..." for transient). */
export class FailingProvider implements ProviderClient {
  constructor(private readonly message: string) {}
  async refresh(): Promise<RefreshResult> {
    throw new Error(this.message);
  }
}

/** Simulates a network timeout with an unknown outcome. */
export class AmbiguousProvider implements ProviderClient {
  async refresh(): Promise<RefreshResult> {
    throw new AmbiguousRefreshError('request timed out; outcome unknown');
  }
}

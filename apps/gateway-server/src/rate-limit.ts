/**
 * Per-owner and per-account call limits: rate-limit bulk send, forward and
 * export, the shapes exfiltration takes.
 *
 * The write gate stops a single unintended write. It does nothing about volume:
 * an approved model, or one driven by injected instructions in fetched content,
 * can page through an entire mailbox or issue tracker one legitimate read at a
 * time. Every call looks fine; the shape of the traffic is the problem.
 *
 * Three buckets, all of which must allow a call:
 *
 *   perOwner        — everything this owner does, across every account
 *   perAccount      — one alias, so a runaway loop on one cannot starve others
 *   perAccountWrite — mutations only, held far tighter than reads
 *
 * and, for Roster's own account tools, perOwnerAccountChange (see below).
 *
 * Writes get their own bucket rather than a share of the read budget because
 * the two failure modes differ in cost: a hundred reads is a bad afternoon, a
 * hundred writes is someone else's inbox.
 *
 * In-memory and per-process, matching the session registry. That is honest for
 * a single instance and NOT a distributed limiter — with multiple replicas each
 * would enforce its own budget. Noted in docs/deployment.md next to the session
 * constraint, since both bite at the same moment.
 */

export interface RateLimitRule {
  /** Burst size: how many calls may happen back-to-back. */
  capacity: number;
  /** Sustained rate. */
  refillPerMinute: number;
}

export interface RateLimitConfig {
  perOwner: RateLimitRule;
  perAccount: RateLimitRule;
  perAccountWrite: RateLimitRule;
  /**
   * Roster's own account tools that ask the person first (set mode, rename,
   * disconnect), across all of a person's accounts. Tighter than a connector
   * write: what these change is the protection itself, and a prompt asked
   * again and again ends up approved out of habit.
   */
  perOwnerAccountChange: RateLimitRule;
}

/**
 * Defaults sized for a person working through a model, not for a crawler.
 *
 * A burst of 60 covers any plausible interactive sequence; 60/min sustained is
 * far above real use and far below what exfiltrating a large account needs.
 * Writes are 10 burst / 10 per minute — every one of those already required a
 * human confirmation, so hitting this ceiling means something is wrong.
 */
export const DEFAULT_RATE_LIMITS: RateLimitConfig = {
  perOwner: { capacity: 120, refillPerMinute: 120 },
  perAccount: { capacity: 60, refillPerMinute: 60 },
  perAccountWrite: { capacity: 10, refillPerMinute: 10 },
  perOwnerAccountChange: { capacity: 5, refillPerMinute: 2 },
};

export interface RateLimitDecision {
  allowed: boolean;
  /** Which bucket refused. Named so the message can say something useful. */
  scope?: 'owner' | 'account' | 'account-write' | 'account-change';
  retryAfterMs?: number;
}

interface Bucket {
  tokens: number;
  lastRefill: number;
  /** Carried on the bucket so the sweep can tell full from merely idle. */
  rule: RateLimitRule;
}

/**
 * Token buckets keyed by string, with an injected clock.
 *
 * Buckets are created lazily and swept when full and idle: keying on
 * (owner, provider, alias) means an unbounded key space, and a limiter that
 * leaks memory per distinct key is its own denial of service.
 */
export class RateLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private readonly now: () => number;
  private readonly config: RateLimitConfig;
  private lastSweep = 0;

  constructor(config: RateLimitConfig = DEFAULT_RATE_LIMITS, now: () => number = () => Date.now()) {
    this.config = config;
    this.now = now;
  }

  /**
   * Decide, and consume on success.
   *
   * Consumption is all-or-nothing across the buckets involved: charging the
   * owner bucket for a call the account bucket then refuses would let a client
   * that is already being throttled burn down an unrelated budget.
   */
  check(
    key: { ownerId: string; provider: string; alias: string },
    mutating: boolean,
  ): RateLimitDecision {
    this.maybeSweep();

    // Widest scope first, and each one is CHECKED before the next is created.
    // Building all three up front meant a refused call still inserted map
    // entries: an owner already past their budget could grow the map without
    // limit just by rotating aliases, turning throttled traffic into memory
    // pressure — the opposite of what throttling is for.
    const owner = this.bucketFor(`owner:${key.ownerId}`, this.config.perOwner);
    if (owner.tokens < 1) return this.refuse('owner', owner, this.config.perOwner);

    const account = this.bucketFor(
      `acct:${key.ownerId}:${key.provider}:${key.alias}`,
      this.config.perAccount,
    );
    if (account.tokens < 1) return this.refuse('account', account, this.config.perAccount);

    const write = mutating
      ? this.bucketFor(
          `write:${key.ownerId}:${key.provider}:${key.alias}`,
          this.config.perAccountWrite,
        )
      : null;
    if (write && write.tokens < 1) {
      return this.refuse('account-write', write, this.config.perAccountWrite);
    }

    // Charged only once every bucket has agreed, so a refusal never leaves a
    // partial consumption behind.
    owner.tokens -= 1;
    account.tokens -= 1;
    if (write) write.tokens -= 1;
    return { allowed: true };
  }

  /**
   * A call to one of Roster's own tools. Counted against the person's overall
   * budget, like every call, and, when it asks the person first, against the
   * tighter account-change budget too. Checked before any prompt is shown.
   */
  checkAccountTool(ownerId: string, asksFirst: boolean): RateLimitDecision {
    this.maybeSweep();
    const owner = this.bucketFor(`owner:${ownerId}`, this.config.perOwner);
    if (owner.tokens < 1) return this.refuse('owner', owner, this.config.perOwner);
    const change = asksFirst
      ? this.bucketFor(`change:${ownerId}`, this.config.perOwnerAccountChange)
      : null;
    if (change && change.tokens < 1) {
      return this.refuse('account-change', change, this.config.perOwnerAccountChange);
    }
    owner.tokens -= 1;
    if (change) change.tokens -= 1;
    return { allowed: true };
  }

  private refuse(
    scope: NonNullable<RateLimitDecision['scope']>,
    bucket: Bucket,
    rule: RateLimitRule,
  ): RateLimitDecision {
    // Time until one whole token is available again.
    const msPerToken = 60_000 / rule.refillPerMinute;
    const deficit = 1 - bucket.tokens;
    return { allowed: false, scope, retryAfterMs: Math.ceil(deficit * msPerToken) };
  }

  private bucketFor(key: string, rule: RateLimitRule): Bucket {
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { tokens: rule.capacity, lastRefill: this.now(), rule };
      this.buckets.set(key, bucket);
      return bucket;
    }
    this.refill(bucket);
    return bucket;
  }

  /** Bring a bucket up to date with the clock. Never exceeds its capacity. */
  private refill(bucket: Bucket): void {
    const now = this.now();
    const elapsed = now - bucket.lastRefill;
    if (elapsed <= 0) return;
    const gained = (elapsed / 60_000) * bucket.rule.refillPerMinute;
    bucket.tokens = Math.min(bucket.rule.capacity, bucket.tokens + gained);
    bucket.lastRefill = now;
  }

  /**
   * Drop buckets that have refilled completely — those alone carry no
   * information, being indistinguishable from one that does not exist.
   *
   * Fullness is the ONLY safe test. An earlier version deleted anything idle
   * for five minutes, which quietly handed back every unspent token: with
   * `capacity: 1000, refillPerMinute: 1`, an exhausted bucket idle for six
   * minutes came back with 1000 rather than the 6 it had earned — a total
   * bypass. The shipped defaults happened to be immune (each refills fully
   * inside five minutes), so it would have surfaced only once someone TIGHTENED
   * a limit, which is the change made to harden this.
   *
   * A bucket that refills too slowly to ever fill up is therefore retained,
   * which is correct: it still holds state someone could otherwise reset.
   */
  private maybeSweep(): void {
    const now = this.now();
    if (now - this.lastSweep < 60_000) return;
    this.lastSweep = now;
    for (const [key, bucket] of this.buckets) {
      this.refill(bucket);
      if (bucket.tokens >= bucket.rule.capacity) this.buckets.delete(key);
    }
  }

  /** Bucket count, for tests asserting the sweep actually reclaims. */
  get size(): number {
    return this.buckets.size;
  }
}

export class RateLimitedError extends Error {
  constructor(decision: RateLimitDecision) {
    const seconds = Math.ceil((decision.retryAfterMs ?? 0) / 1000);
    const what =
      decision.scope === 'account-write'
        ? 'Too many writes to this account'
        : decision.scope === 'account'
          ? 'Too many calls to this account'
          : decision.scope === 'account-change'
            ? 'Too many account changes'
            : 'Too many calls';
    super(`${what}. Roster is rate limiting to slow bulk access; retry in ~${seconds}s.`);
    this.name = 'RateLimitedError';
  }
}

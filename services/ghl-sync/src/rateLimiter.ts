// Token bucket so bursts never exceed GHL limits (CLAUDE.md rule 9).
// Holds up to `capacity` tokens, refilled continuously at `capacity / windowMs`. Each request
// takes one token; when empty, callers wait in FIFO order. Per process: with several replicas,
// give each a share of the location's budget (GHL_RATE_LIMIT_PER_10S).

export interface TokenBucketOptions {
  capacity: number;
  windowMs: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export class TokenBucket {
  private tokens: number;
  private last: number;
  private tail: Promise<void> = Promise.resolve();
  private readonly perMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly opts: TokenBucketOptions) {
    if (opts.capacity < 1 || opts.windowMs <= 0) throw new Error('TokenBucket needs capacity >= 1 and windowMs > 0');
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.perMs = opts.capacity / opts.windowMs;
    this.tokens = opts.capacity;
    this.last = this.now();
  }

  /** Resolves when the caller may send one request. */
  take(): Promise<void> {
    const turn = this.tail.then(() => this.acquire());
    this.tail = turn.catch(() => undefined);
    return turn;
  }

  /** Tokens available right now (for tests and metrics). */
  available(): number {
    this.refill();
    return this.tokens;
  }

  private async acquire(): Promise<void> {
    for (;;) {
      this.refill();
      if (this.tokens >= 1) {
        this.tokens -= 1;
        return;
      }
      await this.sleep(Math.ceil((1 - this.tokens) / this.perMs));
    }
  }

  private refill() {
    const t = this.now();
    this.tokens = Math.min(this.opts.capacity, this.tokens + (t - this.last) * this.perMs);
    this.last = t;
  }
}

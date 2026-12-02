'use strict';

/**
 * 轻量令牌桶限流：内存实现，单进程足够。
 * - key 维度用于“同一 IP / 同一 uid”
 * - 定时清理空闲桶，避免长期运行后 Map 膨胀
 */

class TokenBucket {
  constructor(capacity, refillPerSec, now = Date.now()) {
    this.capacity = Math.max(1, Number(capacity) || 1);
    this.refillPerSec = Math.max(0.0001, Number(refillPerSec) || 1);
    this.tokens = this.capacity;
    this.updatedAt = now;
  }

  take(cost = 1, now = Date.now()) {
    const elapsed = Math.max(0, now - this.updatedAt) / 1000;
    this.tokens = Math.min(this.capacity, this.tokens + elapsed * this.refillPerSec);
    this.updatedAt = now;
    if (this.tokens < cost) {
      return { ok: false, retryAfter: Math.ceil((cost - this.tokens) / this.refillPerSec) };
    }
    this.tokens -= cost;
    return { ok: true, retryAfter: 0 };
  }
}

class RateLimiter {
  constructor({ capacity = 30, refillPerSec = 1, maxKeys = 20000 } = {}) {
    this.capacity = capacity;
    this.refillPerSec = refillPerSec;
    this.maxKeys = maxKeys;
    this.buckets = new Map();
    this._timer = setInterval(() => this.sweep(), 60_000);
    this._timer.unref?.();
  }

  take(key, cost = 1) {
    const name = String(key || 'anonymous');
    const now = Date.now();
    let bucket = this.buckets.get(name);
    if (!bucket) {
      if (this.buckets.size >= this.maxKeys) {
        const oldest = this.buckets.keys().next().value;
        this.buckets.delete(oldest);
      }
      bucket = new TokenBucket(this.capacity, this.refillPerSec, now);
      this.buckets.set(name, bucket);
    }
    return bucket.take(cost, now);
  }

  sweep() {
    const cutoff = Date.now() - 10 * 60_000;
    for (const [key, bucket] of this.buckets) {
      if (bucket.updatedAt < cutoff) this.buckets.delete(key);
    }
  }

  close() {
    clearInterval(this._timer);
  }
}

const loginLimiter = new RateLimiter({ capacity: 8, refillPerSec: 8 / 300, maxKeys: 5000 });
const sessionLimiter = new RateLimiter({ capacity: 30, refillPerSec: 0.5 });
const searchLimiter = new RateLimiter({ capacity: 20, refillPerSec: 0.4 });
const submitLimiter = new RateLimiter({ capacity: 10, refillPerSec: 0.1 });
const apiLimiter = new RateLimiter({ capacity: 120, refillPerSec: 4 });

module.exports = { TokenBucket, RateLimiter, loginLimiter, sessionLimiter, searchLimiter, submitLimiter, apiLimiter };

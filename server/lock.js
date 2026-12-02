'use strict';

/**
 * 进程内原子锁。
 *
 * Node 是单线程事件循环，但“检查 -> await -> 写入”之间会交错；
 * 所有需要串行的临界区（同一 uid 限次、同一天抽歌、日志落盘）都走这里。
 * 锁本身不阻塞事件循环：等待者挂在 Promise 队列上。
 */

class Mutex {
  constructor() {
    this._tail = Promise.resolve();
    this._held = 0;
  }

  get pending() {
    return this._held;
  }

  async run(fn) {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const previous = this._tail;
    this._tail = previous.then(() => gate);
    await previous;
    this._held += 1;
    try {
      return await fn();
    } finally {
      this._held -= 1;
      release();
    }
  }
}

/** 按 key 分段加锁，避免不同用户互相排队。 */
class KeyedMutex {
  constructor() {
    this._map = new Map();
  }

  async run(key, fn) {
    const name = String(key);
    let entry = this._map.get(name);
    if (!entry) {
      entry = { mutex: new Mutex(), users: 0 };
      this._map.set(name, entry);
    }
    entry.users += 1;
    try {
      return await entry.mutex.run(fn);
    } finally {
      entry.users -= 1;
      if (entry.users === 0) this._map.delete(name);
    }
  }

  get size() {
    return this._map.size;
  }
}

/** 下载/抽歌等重任务的并发闸门。 */
class Semaphore {
  constructor(limit = 4) {
    this.limit = Math.max(1, Number(limit) || 1);
    this.active = 0;
    this._queue = [];
  }

  get pending() {
    return this._queue.length;
  }

  async acquire() {
    if (this.active < this.limit) {
      this.active += 1;
      return;
    }
    await new Promise((resolve) => this._queue.push(resolve));
    this.active += 1;
  }

  release() {
    this.active = Math.max(0, this.active - 1);
    const next = this._queue.shift();
    if (next) next();
  }

  async run(fn) {
    await this.acquire();
    try {
      return await fn();
    } finally {
      this.release();
    }
  }
}

module.exports = { Mutex, KeyedMutex, Semaphore };

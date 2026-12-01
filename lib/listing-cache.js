// lib/listing-cache.js — 图片清单的内存缓存：TTL + single-flight
'use strict';

const DEFAULT_TTL_MS = 60 * 1000; // 60s

/**
 * @param {object} options
 * @param {() => Promise<any>} options.list   真正去列举 OSS 的函数
 * @param {number} [options.ttlMs]            缓存有效期（毫秒），非法值回落默认值
 * @param {() => number} [options.now]        时钟（测试可注入）
 * @returns {{ get: () => Promise<any>, invalidate: () => void }}
 */
function createListingCache({ list, ttlMs = DEFAULT_TTL_MS, now = Date.now } = {}) {
  if (typeof list !== 'function') {
    throw new TypeError('createListingCache expects a list() function');
  }
  const ttl = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : DEFAULT_TTL_MS;

  let cached = null; // { value, expiresAt }
  let inflight = null; // 并发请求共享的同一次在途列举
  let generation = 0; // invalidate() 时自增，作废在途结果，避免它写回缓存

  async function get() {
    if (cached && now() < cached.expiresAt) return cached.value;
    if (inflight) return inflight;

    const gen = generation;
    const pending = (async () => {
      const value = await list(); // 失败直接抛出：不写缓存
      if (gen === generation) {
        cached = { value, expiresAt: now() + ttl };
      }
      return value;
    })();

    inflight = pending;
    try {
      return await pending;
    } finally {
      if (inflight === pending) inflight = null;
    }
  }

  function invalidate() {
    cached = null;
    generation += 1;
    inflight = null;
  }

  return { get, invalidate };
}

module.exports = { createListingCache, DEFAULT_TTL_MS };

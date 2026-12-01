'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createListingCache, DEFAULT_TTL_MS } = require('../lib/listing-cache');

function countingList(value = ['a.jpg']) {
  const state = { calls: 0 };
  const fn = async () => {
    state.calls += 1;
    return value.slice();
  };
  fn.state = state;
  return fn;
}

test('TTL 内第二次调用不再访问 client', async () => {
  const list = countingList();
  const cache = createListingCache({ list, ttlMs: 1000 });
  const first = await cache.get();
  const second = await cache.get();
  assert.equal(list.state.calls, 1);
  assert.deepEqual(first, second);
});

test('TTL 过期后重新调用 client', async () => {
  let now = 1000;
  const list = countingList();
  const cache = createListingCache({ list, ttlMs: 500, now: () => now });
  await cache.get();
  now += 499;
  await cache.get();
  assert.equal(list.state.calls, 1, '未到期不应刷新');
  now += 2;
  await cache.get();
  assert.equal(list.state.calls, 2, '过期后应刷新');
});

test('并发调用共享同一次在途列举', async () => {
  let resolveList;
  let calls = 0;
  const list = () => {
    calls += 1;
    return new Promise((resolve) => { resolveList = resolve; });
  };
  const cache = createListingCache({ list, ttlMs: 1000 });

  const p1 = cache.get();
  const p2 = cache.get();
  const p3 = cache.get();
  assert.equal(calls, 1, '三次并发只应触发一次列举');

  resolveList(['a.jpg']);
  const results = await Promise.all([p1, p2, p3]);
  assert.deepEqual(results[0], ['a.jpg']);
  assert.deepEqual(results[1], ['a.jpg']);
  assert.deepEqual(results[2], ['a.jpg']);
  assert.equal(calls, 1);

  await cache.get();
  assert.equal(calls, 1, '成功后结果进入缓存');
});

test('失败不缓存：下一次调用重新尝试', async () => {
  let attempts = 0;
  const list = async () => {
    attempts += 1;
    if (attempts === 1) throw Object.assign(new Error('boom'), { code: 'AccessDenied' });
    return ['ok.jpg'];
  };
  const cache = createListingCache({ list, ttlMs: 60_000 });

  await assert.rejects(cache.get(), /boom/);
  const value = await cache.get();
  assert.deepEqual(value, ['ok.jpg']);
  assert.equal(attempts, 2);

  await cache.get();
  assert.equal(attempts, 2, '第二次成功后应缓存');
});

test('invalidate() 后立即刷新', async () => {
  const list = countingList();
  const cache = createListingCache({ list, ttlMs: 60_000 });
  await cache.get();
  await cache.get();
  assert.equal(list.state.calls, 1);

  cache.invalidate();
  await cache.get();
  assert.equal(list.state.calls, 2);
});

// 关键时序：invalidate() 发生在旧列举**仍未 resolve** 时，且中间不再发起第二次 get()。
// 这样旧结果一旦回写缓存，下一次 get() 就会命中它——从而真正锁住 generation 判据。
test('invalidate() 期间的在途结果不回写缓存', async () => {
  let now = 1000;
  const resolvers = [];
  let calls = 0;
  const list = () => {
    calls += 1;
    const value = calls === 1 ? ['old'] : ['new'];
    return new Promise((resolve) => resolvers.push(() => resolve(value)));
  };
  const cache = createListingCache({ list, ttlMs: 60_000, now: () => now });

  // a) 发起在途列举，挂起不 resolve
  const stale = cache.get();
  assert.equal(calls, 1, 'invalidate 前应有 1 次在途列举');
  assert.equal(resolvers.length, 1);

  // b) 在途中作废缓存
  cache.invalidate();

  // c) 让旧在途结果 resolve，旧调用方拿到自己的结果
  resolvers[0]();
  assert.deepEqual(await stale, ['old'], '旧调用方仍应拿到自己的结果');
  now += 1; // 时间推进，排除 TTL 恰好过期的干扰（TTL 远未到）

  // d) 再次 get()：必须重新列举，且不能返回被回写的旧结果
  const freshPending = cache.get();
  assert.equal(calls, 2, 'invalidate 之后必须重新调用 list');
  resolvers[1]();
  const fresh = await freshPending;
  assert.deepEqual(fresh, ['new'], '不能命中旧在途结果回写的缓存');

  // 新结果正常进入缓存
  assert.deepEqual(await cache.get(), ['new'], '新结果应进入缓存');
  assert.equal(calls, 2);

  // 两次列举的 resolver 都已被消费，无悬挂调用
  assert.equal(resolvers.length, 2);
});

test('非法 ttl 回落默认值，缺 list 抛 TypeError', () => {
  assert.equal(DEFAULT_TTL_MS, 60_000);
  assert.throws(() => createListingCache({}), TypeError);
  const cache = createListingCache({ list: async () => [], ttlMs: -5 });
  assert.ok(cache);
});

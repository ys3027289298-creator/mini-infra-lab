
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createFixedWindowLimiter,
  createSlidingCounterStore,
  createSlidingWindow,
} from '../src/ratelimit.mjs';
import { buildBoundaryTrace } from '../src/scenario.mjs';

test('固定窗口：窗口内限次，跨桶重置', () => {
  let t = 0;
  const w = createFixedWindowLimiter({ limit: 2, windowMs: 1000, now: () => t });
  assert.equal(w.allow(0).ok, true);
  assert.equal(w.allow(500).ok, true);
  assert.equal(w.allow(999).ok, false);
  t = 1000;
  assert.equal(w.allow(1000).ok, true); // 新窗口
});

test('固定窗口边界反例：边界前后各 10 次双爆发全部放行（2 倍限额）', () => {
  const w = createFixedWindowLimiter({ limit: 10, windowMs: 1000 });
  let admitted = 0;
  for (const req of buildBoundaryTrace()) {
    if (w.allow(req.t).ok) admitted += 1;
  }
  assert.equal(admitted, 20); // 10（窗口 0）+ 10（窗口 1）
});

test('滑动窗口边界对照：同样的双爆发只放 10 次（任意 1000ms 滚动窗 ≤ 10）', () => {
  const store = createSlidingCounterStore();
  let admitted = 0;
  for (const req of buildBoundaryTrace()) {
    const r = store.authorize([{ dim: 'w', key: 'boundary', limit: 10, windowMs: 1000 }], req.t);
    if (r.ok) admitted += 1;
  }
  assert.equal(admitted, 10);
  // 边界后爆发的第一个请求就被拒：旧时间戳仍在滚动窗内
  assert.equal(store.count('boundary', 1000, 1001), 10);
});

test('既有 createSlidingWindow 与新 store 过期口径一致', () => {
  const clock = { t: 0 };
  const w = createSlidingWindow({ limit: 1, windowMs: 100, now: () => clock.t });
  assert.equal(w.allow().ok, true);
  clock.t = 99;
  assert.equal(w.allow().ok, false); // age=99 < 100
  clock.t = 100;
  assert.equal(w.allow().ok, true); // age=100 >= 100，滑出
});

test('滑动 store 多键互不影响，authorize 全有或全无', () => {
  const store = createSlidingCounterStore();
  const entries = [
    { dim: 'user', key: 'u:1', limit: 1, windowMs: 1000 },
    { dim: 'ip', key: 'ip:1', limit: 10, windowMs: 1000 },
  ];
  assert.equal(store.authorize(entries, 0).ok, true);
  const second = store.authorize(entries, 1);
  assert.equal(second.ok, false); // user 到顶
  // 失败的那次没有写入任何键
  assert.equal(store.count('u:1', 1000, 1), 1);
  assert.equal(store.count('ip:1', 1000, 1), 1);
});

test('滑动窗口内存随请求增长但过期会裁剪', () => {
  const store = createSlidingCounterStore();
  for (let i = 0; i < 100; i += 1) {
    store.record('k', 1000, i * 10); // t=0..990，窗口 1000
  }
  assert.equal(store.size(), 100);
  store.count('k', 1000, 5000); // 触发裁剪
  assert.equal(store.count('k', 1000, 5000), 0);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeStudio, studioRejection } from './index.mjs';

function assertRateLimited(result) {
  assert.deepEqual(result, {
    status: 429, retryable: true, cooldownScope: 'model', retryAfterMs: 180000,
    body: { code: 'RATE_LIMITED', retryable: true, error: 'AI Studio 当前账号触发限流或配额受限，将自动切换其他可用账号' },
  });
}

test('订阅通道 HTTP 和 RPC 限流均按模型冷却', () => {
  assertRateLimited(studioRejection(429, ''));
  assertRateLimited(studioRejection(403, 'RATE_LIMIT'));
  assertRateLimited(decodeStudio(JSON.stringify({ error: { status: 'RESOURCE_EXHAUSTED' } }), 'chat'));
  assertRateLimited(decodeStudio(JSON.stringify([[], [8, 'RATE_LIMIT']]), 'video'));
  assert.equal(studioRejection(429, '{"task_id":"accepted"}'), null);
  assert.equal(studioRejection(500, 'unknown'), null);
  assert.equal(studioRejection(429, 'billing'), null);
  assert.equal(decodeStudio('{"candidates":[{"content":{"parts":[{"text":"RATE_LIMIT"}]}}]}', 'chat').text, 'RATE_LIMIT');
});

test('模型权限拒绝时返回 403 和五分钟冷却', () => {
  assert.deepEqual(studioRejection(403, 'Forbidden'), {
    status: 403, retryable: true, cooldownScope: 'model', retryAfterMs: 300000,
    body: {
      code: 'ACCOUNT_MODEL_UNAUTHORIZED', retryable: true,
      error: 'AI Studio 当前账号无权访问该模型，将自动切换其他可用账号',
    },
  });
});

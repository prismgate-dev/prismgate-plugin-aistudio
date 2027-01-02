import { runInNewContext } from 'node:vm';
import { createHash } from 'node:crypto';
import { buildSapisidAuth } from './google-web.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import plugin, { decodeStudio, studioRejection } from './index.mjs';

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

test('清单声明的默认配置与执行行为一致', () => {
  const manifest = JSON.parse(readFileSync(new URL('./prism-plugin.json', import.meta.url), 'utf8'));
  assert.deepEqual(Object.fromEntries(manifest.configSchema.map(field => [field.key, field.default])), { defaultChannel: 'auto', defaultVoice: 'Kore' });
});

test('生成通道限制候选账号，自动模式优先网页订阅', async () => {
  const accounts = [{ id: 'key', mode: 'api-key' }, { id: 'web', mode: 'web' }];
  let settings;
  const ctx = { store: { read: key => key === 'plugin-config/aistudio' ? settings : accounts } };
  const provider = plugin({ webProvider: () => ({
    async models(ctx) {
      const accountIds = ctx.store.read('ext-accounts/aistudio').map(account => account.id);
      return [{ id: 'tts', accountId: accountIds[0], accountIds,
        accountOptions: accountIds.map(accountId => ({ accountId, quotaState: 'ok' })) }];
    },
    endpoint(ctx, { accountId }) {
      const account = ctx.store.read('ext-accounts/aistudio').find(row => row.id === accountId);
      if (!account) throw Error('没有可用账号');
      return { mode: account.mode, accountId, baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai' };
    },
  }) });
  assert.deepEqual((await provider.models(ctx))[0].accountIds, ['web']);
  settings = { defaultChannel: 'subscription' };
  assert.deepEqual((await provider.models(ctx))[0].accountIds, ['web']);
  assert.throws(() => provider.endpoint(ctx, { accountId: 'key' }), /没有可用账号/);
  settings = { defaultChannel: 'api-key' };
  assert.deepEqual((await provider.models(ctx))[0].accountIds, ['key']);
  assert.throws(() => provider.endpoint(ctx, { accountId: 'web' }), /没有可用账号/);
  assert.equal(provider.endpoint(ctx, { accountId: 'key' }).mode, 'stdio');
});

test('网页订阅请求使用 Kore、自定义音色和显式请求音色', async () => {
  const provider = plugin({ webProvider: options => options });
  const request = { kind: 'speech', model: 'gemini-3.1-flash-tts-preview', account: { profileId: 'test' } };
  for (const [cfg, voice, expected] of [[{}, undefined, 'Kore'], [{ defaultVoice: 'Puck' }, undefined, 'Puck'],
    [{ defaultChannel: 'subscription', defaultVoice: 'Puck' }, 'Aoede', 'Aoede']]) {
    const result = await provider.execute({
      store: { read: key => key === 'plugin-config/aistudio' ? cfg : undefined },
      webFetch: async (_id, url, options) => {
        if (!url.endsWith('/GenerateContent')) return { status: 200, ok: true, text: () => '[]' };
        assert.deepEqual(JSON.parse(options.body)[3][15], [[[expected]]]);
        return { status: 200, ok: true, text: () => JSON.stringify({ candidates: [{
          content: { parts: [{ inlineData: { mimeType: 'audio/L16;rate=24000', data: 'AAA=' } }] },
        }] }) };
      },
    }, { ...request, body: { input: '你好', voice } });
    assert.equal(result.content_type, 'audio/wav');
  }
  const blocked = await provider.execute({ store: { read: () => ({ defaultChannel: 'api-key' }) } }, request);
  assert.equal(blocked.status, 403);
});

test('配置读取优先 ctx.config.get，并兼容旧 store', async () => {
  const accounts = [{ id: 'key', mode: 'api-key' }, { id: 'web', mode: 'web' }];
  const provider = plugin({ webProvider: () => ({
    async models(ctx) {
      const accountIds = ctx.store.read('ext-accounts/aistudio').map(account => account.id);
      return [{ id: 'tts', accountId: accountIds[0], accountIds,
        accountOptions: accountIds.map(accountId => ({ accountId, quotaState: 'ok' })) }];
    },
    endpoint(ctx, { accountId }) {
      const account = ctx.store.read('ext-accounts/aistudio').find(row => row.id === accountId);
      if (!account) throw Error('没有可用账号');
      return { mode: account.mode, accountId, baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai' };
    },
  }) });
  const ctx = {
    config: { get: () => ({ defaultChannel: 'api-key' }) },
    store: { read: key => key === 'plugin-config/aistudio' ? { defaultChannel: 'subscription' } : accounts },
  };
  assert.deepEqual((await provider.models(ctx))[0].accountIds, ['key']);
});

test('运行时声明 Google 登录引导与邮箱未识别提示', async () => {
  const provider = plugin({ webProvider: () => ({
    async status() { return { id: 'aistudio', running: false }; },
  }) });
  const status = await provider.status({});
  assert.equal(status.accountPrompt.title, '添加 Google 账号');
  assert.equal(status.accountPrompt.identifierLabel, 'Google 邮箱');
  assert.match(status.identityMissingHint, /邮箱/);
});

test('双通道并发发现模型不互相覆盖账号', async () => {
  const data = {
    'ext-accounts/aistudio': [
      { id: 'web-1', mode: 'web', profileId: 'p-web' },
      { id: 'key-1', mode: 'api-key', apiKey: 'mock-key' },
    ],
  };
  const store = {
    read: key => (data[key] === undefined ? undefined : structuredClone(data[key])),
    save: (key, value) => { data[key] = structuredClone(value); },
  };
  const provider = plugin({ webProvider: () => ({
    async models(ctx) {
      const visible = ctx.store.read('ext-accounts/aistudio') || [];
      await new Promise(resolve => setImmediate(resolve));
      ctx.store.save('ext-accounts/aistudio', visible.map(account => ({
        ...account, cachedModels: [{ id: 'discovered-' + account.id }],
      })));
      return visible.map(account => ({
        id: 'model-' + account.id, accountIds: [account.id],
        accountOptions: [{ accountId: account.id, quotaState: 'ok' }],
      }));
    },
    endpoint() { throw Error('unused'); },
  }) });
  await Promise.all([
    provider.models({ store, config: { get: () => ({ defaultChannel: 'subscription' }) } }),
    provider.models({ store, config: { get: () => ({ defaultChannel: 'api-key' }) } }),
  ]);
  const saved = store.read('ext-accounts/aistudio');
  assert.deepEqual(saved.map(account => account.id).sort(), ['key-1', 'web-1']);
  assert.equal(saved.find(account => account.id === 'web-1').mode, 'web');
  assert.equal(saved.find(account => account.id === 'key-1').mode, 'api-key');
});

test('官方开发者 API 语音请求携带配置音色，显式音色优先', async t => {
  let voiceName;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.match(url, /\/models\/gemini-3\.1-flash-tts-preview:generateContent$/);
    assert.equal(options.headers['x-goog-api-key'], 'mock-key');
    voiceName = JSON.parse(options.body).generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName;
    return Response.json({ candidates: [{ content: {
      parts: [{ inlineData: { mimeType: 'audio/L16;rate=24000', data: 'AAA=' } }],
    } }] });
  });
  const provider = plugin({ webProvider: () => ({
    execute: async () => ({ delegateHttp: true }),
    endpoint: () => ({ mode: 'api-key', accountId: 'key', apiKey: 'mock-key',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai' }),
  }) });
  for (const [cfg, voice, expected] of [[{}, undefined, 'Kore'], [{ defaultVoice: 'Puck' }, undefined, 'Puck'],
    [{ defaultVoice: 'Puck' }, 'Aoede', 'Aoede']]) {
    const output = await provider.execute({ store: { read: () => cfg } }, {
      accountId: 'key', kind: 'speech', model: 'gemini-3.1-flash-tts-preview', body: { input: '你好', voice },
    });
    assert.equal(output.content_type, 'audio/wav');
    assert.equal(voiceName, expected);
  }
});

test('页面身份回调可独立运行，仅返回同源且唯一的账号', () => {
  const { pageIdentity } = plugin({ webProvider: options => options });
  assert.equal(typeof pageIdentity, 'function');
  const origin = 'https://example.invalid';
  const page = {
    location: { origin },
    window: { WIZ_global_data: { oPEP7c: 'Alice@example.invalid' } },
    document: { querySelectorAll: () => [] }
  };
  const identify = runInNewContext('(' + pageIdentity.toString() + ')', page);
  assert.equal(identify('https://other.invalid', true), null);
  assert.equal(identify(origin, () => null, false), 'al•••ce@example.invalid');
  assert.equal(identify(origin, () => null, true), 'alice@example.invalid');
  assert.equal(identify(origin, false), 'al•••ce@example.invalid');
  assert.equal(identify(origin, true), 'alice@example.invalid');
  page.document.querySelectorAll = () => [{
    getClientRects: () => [{}], closest: () => null,
    getAttribute: () => 'other@example.invalid'
  }];
  assert.equal(identify(origin, true), null);
});

test('本地签名支持第三方 Cookie 回退和同名覆盖', () => {
  const origin = 'https://example.invalid';
  assert.equal(buildSapisidAuth([], origin), '');
  const auth = buildSapisidAuth([
    { name: '__Secure-3PAPISID', value: 'old' },
    { name: '__Secure-3PAPISID', value: 'mock3' },
    { name: '__Secure-1PAPISID', value: 'mock1' }
  ], origin);
  const [, ts] = /^SAPISIDHASH (\d+)_/.exec(auth);
  const sign = value => ts + '_' + createHash('sha1').update([ts, value, origin].join(' ')).digest('hex');
  assert.equal(auth, ['SAPISIDHASH', sign('mock3'), 'SAPISID1PHASH', sign('mock1'), 'SAPISID3PHASH', sign('mock3')].join(' '));
});

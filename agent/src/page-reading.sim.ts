import test from 'node:test';
import assert from 'node:assert/strict';
import type { Api, AssistantMessage, Context, Model, SimpleStreamOptions } from '@earendil-works/pi-ai';
import { PAGE_READ_SCOPE_MAX_TOKENS, PAGE_READ_SCOPE_TIMEOUT_MS, pageReading, pageReadScope } from './page-reading.js';
import { SideCallError, type SideCallHost } from './side-judgment.js';

const customModel: Model<Api> = {
  id: 'custom-reasoning',
  name: 'custom-reasoning',
  api: 'openai-completions',
  provider: 'custom',
  baseUrl: 'http://127.0.0.1:3425/v1',
  reasoning: false,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 131072,
  maxTokens: 8192,
};

function reply(text: string): AssistantMessage {
  return {
    role: 'assistant',
    content: text ? [{ type: 'text', text }] : [],
    api: customModel.api,
    provider: customModel.provider,
    model: customModel.id,
    usage: { input: 100, output: 12, cacheRead: 0, cacheWrite: 0, totalTokens: 112, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: 'stop',
    timestamp: Date.now(),
  };
}

function scriptedHost(outputs: string[], seen: Array<{ context: Context; options?: SimpleStreamOptions }>): SideCallHost {
  let index = 0;
  return {
    models: {
      completeSimple: async (_model, context, options) => {
        seen.push({ context, options });
        return reply(outputs[Math.min(index++, outputs.length - 1)] ?? '');
      },
    },
  };
}

test('pageReadScope 放宽自定义端点预算且首轮有效 JSON 不触发重试', async () => {
  for (const expected of ['local', 'whole', 'none'] as const) {
    const seen: Array<{ context: Context; options?: SimpleStreamOptions }> = [];
    const scope = await pageReadScope(scriptedHost([JSON.stringify({ scope: expected })], seen), customModel, ['查看规范版本']);
    assert.equal(scope, expected);
    assert.equal(seen.length, 1);
    assert.ok((seen[0]!.options?.maxTokens ?? 0) >= PAGE_READ_SCOPE_MAX_TOKENS);
    assert.ok(PAGE_READ_SCOPE_TIMEOUT_MS >= 15_000);
  }
});

test('pageReadScope 首次空回或畸形 JSON 时按格式重试一次并恢复', async () => {
  for (const bad of ['', 'local', '{"scope":']) {
    const seen: Array<{ context: Context; options?: SimpleStreamOptions }> = [];
    const scope = await pageReadScope(scriptedHost([bad, '{"scope":"local"}'], seen), customModel, ['Array.prototype.toSorted 在第几节？']);
    assert.equal(scope, 'local');
    assert.equal(seen.length, 2);
  }
});

test('pageReadScope 两次非法或越界枚举时失败关闭', async () => {
  for (const bad of ['{"scope":"partial"}', 'not json']) {
    const seen: Array<{ context: Context; options?: SimpleStreamOptions }> = [];
    await assert.rejects(
      () => pageReadScope(scriptedHost([bad, bad], seen), customModel, ['总结整篇文章']),
      error => error instanceof SideCallError && error.reason === 'bad_format',
    );
    assert.equal(seen.length, 2);
  }
});

test('pageReadScope 仅保留最近 4 条请求并脱敏密钥文本', async () => {
  const seen: Array<{ context: Context; options?: SimpleStreamOptions }> = [];
  const secret = 'sk-proj-1234567890abcdefghijklmnop';
  const scope = await pageReadScope(
    scriptedHost(['{"scope":"local"}'], seen),
    customModel,
    ['r1', 'r2', 'r3', 'r4', `r5 ${secret}`],
  );
  assert.equal(scope, 'local');
  const sent = String(seen[0]!.context.messages[0]?.content ?? '');
  assert.ok(!sent.includes(secret));
  assert.ok(!sent.includes('"r1"'));
  assert.ok(sent.includes('"r2"'));
});

test('pageReading 接受完整结构并拒绝总字数小于正文长度的损坏结果', () => {
  assert.deepEqual(pageReading({ text: 'hello', totalChars: 5, url: 'https://example.com' }), { text: 'hello', totalChars: 5, url: 'https://example.com' });
  assert.equal(pageReading({ text: 'hello', totalChars: 3, url: 'https://example.com' }), null);
  assert.equal(pageReading({ text: 'hello', totalChars: 5 }), null);
  assert.equal(pageReading(null), null);
});

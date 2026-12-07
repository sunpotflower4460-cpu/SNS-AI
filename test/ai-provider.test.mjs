import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { runAiTask, providerOrderFor } from '../src/ai/provider.mjs';
import { __test as anthropicTest } from '../src/ai/anthropic-task.mjs';

const USAGE_STATE = fileURLToPath(new URL('../data/usage-state.json', import.meta.url));
const USAGE_FILE = fileURLToPath(new URL('../data/usage.jsonl', import.meta.url));

function saveEnv(...names) { return Object.fromEntries(names.map((n) => [n, process.env[n]])); }
function restoreEnv(saved) { for (const [n, v] of Object.entries(saved)) v === undefined ? delete process.env[n] : process.env[n] = v; }
async function snap(path) { try { return { exists: true, bytes: await readFile(path) }; } catch (e) { if (e.code === 'ENOENT') return { exists: false }; throw e; } }
async function restoreFile(path, saved) { if (!saved.exists) return rm(path, { force: true }); await writeFile(path, saved.bytes); }

test('providerOrderFor resolves per-task override, then account-wide order, then the repository default', () => {
  assert.deepEqual(providerOrderFor({}, 'anything'), ['groq', 'openai']);
  assert.deepEqual(providerOrderFor({ ai: { providers: ['openai'] } }, 'anything'), ['openai']);
  assert.deepEqual(providerOrderFor({ ai: { providers: ['openai'], tasks: { triage: { providers: ['groq'] } } } }, 'triage'), ['groq']);
  assert.deepEqual(providerOrderFor({ ai: { providers: ['openai'], tasks: { triage: { providers: ['groq'] } } } }, 'other'), ['openai']);
  assert.deepEqual(providerOrderFor({ ai: { providers: ['bogus', 'openai'] } }, 'x'), ['openai'], 'unknown provider names are dropped, not fatal');
});

test('runAiTask uses the first configured provider and tags the result with which one ran', async () => {
  const env = saveEnv('GROQ_API_KEY');
  process.env.GROQ_API_KEY = 'test-groq-key';
  const previousFetch = globalThis.fetch;
  const usageBefore = await snap(USAGE_STATE);
  const jsonlBefore = await snap(USAGE_FILE);
  try {
    globalThis.fetch = async (url) => {
      assert.equal(String(url), 'https://api.groq.com/openai/v1/chat/completions');
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ items: [] }) } }] }), { status: 200 });
    };
    const account = { budgets: { enabled: true, groqCallsPerDay: 10 } };
    const result = await runAiTask('acct', account, 'research-triage', { system: 's', user: 'u', schema: { type: 'object' } });
    assert.equal(result.provider, 'groq');
    assert.deepEqual(result.data, { items: [] });
  } finally {
    globalThis.fetch = previousFetch;
    restoreEnv(env);
    await restoreFile(USAGE_STATE, usageBefore);
    await restoreFile(USAGE_FILE, jsonlBefore);
  }
});

test('runAiTask falls forward to OpenAI when Groq has no API key configured', async () => {
  const env = saveEnv('GROQ_API_KEY', 'OPENAI_API_KEY');
  delete process.env.GROQ_API_KEY;
  process.env.OPENAI_API_KEY = 'test-openai-key';
  const previousFetch = globalThis.fetch;
  const usageBefore = await snap(USAGE_STATE);
  const jsonlBefore = await snap(USAGE_FILE);
  try {
    globalThis.fetch = async (url) => {
      assert.equal(String(url), 'https://api.openai.com/v1/responses');
      return new Response(JSON.stringify({ output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ items: [] }) }] }] }), { status: 200 });
    };
    const account = { budgets: { enabled: true, openaiCallsPerDay: 10 } };
    const result = await runAiTask('acct', account, 'research-triage', { system: 's', user: 'u', schema: { type: 'object' } });
    assert.equal(result.provider, 'openai');
  } finally {
    globalThis.fetch = previousFetch;
    restoreEnv(env);
    await restoreFile(USAGE_STATE, usageBefore);
    await restoreFile(USAGE_FILE, jsonlBefore);
  }
});

test('runAiTask falls forward to OpenAI when the Groq daily budget is exhausted, without exceeding the configured cap', async () => {
  const env = saveEnv('GROQ_API_KEY', 'OPENAI_API_KEY');
  process.env.GROQ_API_KEY = 'test-groq-key';
  process.env.OPENAI_API_KEY = 'test-openai-key';
  const previousFetch = globalThis.fetch;
  const usageBefore = await snap(USAGE_STATE);
  const jsonlBefore = await snap(USAGE_FILE);
  try {
    let groqCalls = 0;
    globalThis.fetch = async (url) => {
      if (String(url).includes('groq.com')) { groqCalls += 1; return new Response('{}', { status: 200 }); }
      return new Response(JSON.stringify({ output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ items: [] }) }] }] }), { status: 200 });
    };
    const account = { budgets: { enabled: true, groqCallsPerDay: 0, openaiCallsPerDay: 10 } };
    const result = await runAiTask('budget-acct', account, 'research-triage', { system: 's', user: 'u', schema: { type: 'object' } });
    assert.equal(result.provider, 'openai');
    assert.equal(groqCalls, 0, 'an exhausted budget must block the call before it is ever made, not just after');
  } finally {
    globalThis.fetch = previousFetch;
    restoreEnv(env);
    await restoreFile(USAGE_STATE, usageBefore);
    await restoreFile(USAGE_FILE, jsonlBefore);
  }
});

const TRIAGE_LIKE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['items'],
  properties: {
    items: {
      type: 'array',
      maxItems: 20,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['index', 'relevance'],
        properties: {
          index: { type: 'number' },
          relevance: { type: 'number', minimum: 0, maximum: 100 }
        }
      }
    }
  }
};

function anthropicResponse(payload, { stopReason = 'end_turn', status = 200 } = {}) {
  return new Response(JSON.stringify({
    content: [{ type: 'text', text: typeof payload === 'string' ? payload : JSON.stringify(payload) }],
    stop_reason: stopReason
  }), { status });
}

function openAiResponse(payload) {
  return new Response(JSON.stringify({ output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(payload) }] }] }), { status: 200 });
}

test('providerOrderFor accepts anthropic in per-task provider lists', () => {
  assert.deepEqual(
    providerOrderFor({ ai: { providers: ['openai'], tasks: { 'research-triage': { providers: ['anthropic'] } } } }, 'research-triage'),
    ['anthropic']
  );
});

test('anthropic model resolution follows argument, account config, environment, then the Haiku default', () => {
  const env = saveEnv('ANTHROPIC_MODEL');
  try {
    delete process.env.ANTHROPIC_MODEL;
    assert.equal(anthropicTest.resolveModel({ ai: { anthropicModel: 'account-model' } }, 'arg-model'), 'arg-model');
    assert.equal(anthropicTest.resolveModel({ ai: { anthropicModel: 'account-model' } }), 'account-model');
    process.env.ANTHROPIC_MODEL = 'env-model';
    assert.equal(anthropicTest.resolveModel({ ai: {} }), 'env-model');
    delete process.env.ANTHROPIC_MODEL;
    assert.equal(anthropicTest.resolveModel({}), 'claude-haiku-5-5');
    assert.equal(anthropicTest.ANTHROPIC_VERSION, '2026-10-21');
  } finally { restoreEnv(env); }
});

test('anthropic schema sanitization strips unsupported constraints while local validation still enforces them', () => {
  const sanitized = anthropicTest.sanitizeSchema(TRIAGE_LIKE_SCHEMA);
  assert.equal(sanitized.properties.items.maxItems, undefined);
  assert.equal(sanitized.properties.items.items.properties.relevance.minimum, undefined);
  assert.equal(sanitized.properties.items.items.properties.relevance.maximum, undefined);
  assert.doesNotThrow(() => anthropicTest.validateAgainstSchema({ items: [{ index: 0, relevance: 100 }] }, TRIAGE_LIKE_SCHEMA));
  assert.throws(() => anthropicTest.validateAgainstSchema({ items: [{ index: 0, relevance: 101 }] }, TRIAGE_LIKE_SCHEMA), /above maximum 100/);
  assert.throws(
    () => anthropicTest.validateAgainstSchema({ items: Array.from({ length: 21 }, (_, index) => ({ index, relevance: 1 })) }, TRIAGE_LIKE_SCHEMA),
    /above maxItems 20/
  );
});

test('runAiTask runs Anthropic with a sanitized structured-output schema and no temperature', async () => {
  const env = saveEnv('ANTHROPIC_API_KEY', 'ANTHROPIC_MODEL');
  process.env.ANTHROPIC_API_KEY = 'test-anthropic-key';
  delete process.env.ANTHROPIC_MODEL;
  const previousFetch = globalThis.fetch;
  const usageBefore = await snap(USAGE_STATE);
  const jsonlBefore = await snap(USAGE_FILE);
  try {
    globalThis.fetch = async (url, options = {}) => {
      assert.equal(String(url), 'https://api.anthropic.com/v1/messages');
      assert.equal(options.headers['x-api-key'], 'test-anthropic-key');
      assert.equal(options.headers['anthropic-version'], '2026-10-21');
      const body = JSON.parse(String(options.body));
      assert.equal(body.model, 'claude-haiku-5-5');
      assert.equal('temperature' in body, false, 'the Anthropic task deliberately omits temperature');
      assert.equal(body.output_config.format.type, 'json_schema');
      assert.equal(body.output_config.format.schema.properties.items.maxItems, undefined);
      assert.equal(body.output_config.format.schema.properties.items.items.properties.relevance.minimum, undefined);
      return anthropicResponse({ items: [{ index: 0, relevance: 88 }] });
    };
    const account = { ai: { tasks: { 'research-triage': { providers: ['anthropic'] } } }, budgets: { enabled: true, anthropicCallsPerDay: 10 } };
    const result = await runAiTask('anthropic-acct', account, 'research-triage', { system: 's', user: 'u', schema: TRIAGE_LIKE_SCHEMA });
    assert.equal(result.provider, 'anthropic');
    assert.deepEqual(result.data, { items: [{ index: 0, relevance: 88 }] });
  } finally {
    globalThis.fetch = previousFetch;
    restoreEnv(env);
    await restoreFile(USAGE_STATE, usageBefore);
    await restoreFile(USAGE_FILE, jsonlBefore);
  }
});

test('runAiTask fails on a missing Anthropic key before consuming budget or calling the API', async () => {
  const env = saveEnv('ANTHROPIC_API_KEY');
  delete process.env.ANTHROPIC_API_KEY;
  const previousFetch = globalThis.fetch;
  const usageBefore = await snap(USAGE_STATE);
  const jsonlBefore = await snap(USAGE_FILE);
  try {
    let calls = 0;
    globalThis.fetch = async () => { calls += 1; return anthropicResponse({ items: [] }); };
    const account = { ai: { tasks: { 'research-triage': { providers: ['anthropic'] } }, allowFallback: false }, budgets: { enabled: true, anthropicCallsPerDay: 10 } };
    await assert.rejects(
      runAiTask('anthropic-acct', account, 'research-triage', { system: 's', user: 'u', schema: TRIAGE_LIKE_SCHEMA }),
      (error) => error.code === 'ANTHROPIC_KEY_MISSING'
    );
    assert.equal(calls, 0);
    assert.deepEqual(await snap(USAGE_STATE), usageBefore, 'a missing key must not consume budget');
    assert.deepEqual(await snap(USAGE_FILE), jsonlBefore, 'a missing key must not write a usage row');
  } finally {
    globalThis.fetch = previousFetch;
    restoreEnv(env);
    await restoreFile(USAGE_STATE, usageBefore);
    await restoreFile(USAGE_FILE, jsonlBefore);
  }
});

test('runAiTask blocks Anthropic before the API call when its daily budget is exhausted', async () => {
  const env = saveEnv('ANTHROPIC_API_KEY');
  process.env.ANTHROPIC_API_KEY = 'test-anthropic-key';
  const previousFetch = globalThis.fetch;
  const usageBefore = await snap(USAGE_STATE);
  const jsonlBefore = await snap(USAGE_FILE);
  try {
    let calls = 0;
    globalThis.fetch = async () => { calls += 1; return anthropicResponse({ items: [] }); };
    const account = { ai: { tasks: { 'research-triage': { providers: ['anthropic'] } }, allowFallback: false }, budgets: { enabled: true, anthropicCallsPerDay: 0 } };
    await assert.rejects(
      runAiTask('anthropic-acct', account, 'research-triage', { system: 's', user: 'u', schema: TRIAGE_LIKE_SCHEMA }),
      (error) => error.code === 'BUDGET_EXHAUSTED' && error.kind === 'anthropic'
    );
    assert.equal(calls, 0, 'an exhausted Anthropic budget must block the call before it is made');
  } finally {
    globalThis.fetch = previousFetch;
    restoreEnv(env);
    await restoreFile(USAGE_STATE, usageBefore);
    await restoreFile(USAGE_FILE, jsonlBefore);
  }
});

test('runAiTask falls forward to OpenAI when Anthropic returns invalid JSON', async () => {
  const env = saveEnv('ANTHROPIC_API_KEY', 'OPENAI_API_KEY');
  process.env.ANTHROPIC_API_KEY = 'test-anthropic-key';
  process.env.OPENAI_API_KEY = 'test-openai-key';
  const previousFetch = globalThis.fetch;
  const usageBefore = await snap(USAGE_STATE);
  const jsonlBefore = await snap(USAGE_FILE);
  try {
    globalThis.fetch = async (url) => {
      if (String(url).includes('anthropic.com')) return anthropicResponse('this is not json');
      return openAiResponse({ items: [] });
    };
    const account = {
      ai: { tasks: { 'research-triage': { providers: ['anthropic', 'openai'] } } },
      budgets: { enabled: true, anthropicCallsPerDay: 10, openaiCallsPerDay: 10 }
    };
    const result = await runAiTask('anthropic-acct', account, 'research-triage', { system: 's', user: 'u', schema: TRIAGE_LIKE_SCHEMA });
    assert.equal(result.provider, 'openai');
    assert.deepEqual(result.data, { items: [] });
  } finally {
    globalThis.fetch = previousFetch;
    restoreEnv(env);
    await restoreFile(USAGE_STATE, usageBefore);
    await restoreFile(USAGE_FILE, jsonlBefore);
  }
});

test('runAiTask treats Anthropic refusals and max_tokens truncation as provider failures', async () => {
  const env = saveEnv('ANTHROPIC_API_KEY');
  process.env.ANTHROPIC_API_KEY = 'test-anthropic-key';
  const previousFetch = globalThis.fetch;
  const usageBefore = await snap(USAGE_STATE);
  const jsonlBefore = await snap(USAGE_FILE);
  const account = { ai: { tasks: { 'research-triage': { providers: ['anthropic'] } }, allowFallback: false }, budgets: { enabled: true, anthropicCallsPerDay: 10 } };
  try {
    globalThis.fetch = async () => anthropicResponse({ items: [] }, { stopReason: 'refusal' });
    await assert.rejects(
      runAiTask('anthropic-acct', account, 'research-triage', { system: 's', user: 'u', schema: TRIAGE_LIKE_SCHEMA }),
      (error) => error.code === 'ANTHROPIC_REFUSAL'
    );
    globalThis.fetch = async () => anthropicResponse({ items: [{ index: 0, relevance: 10 }] }, { stopReason: 'max_tokens' });
    await assert.rejects(
      runAiTask('anthropic-acct', account, 'research-triage', { system: 's', user: 'u', schema: TRIAGE_LIKE_SCHEMA }),
      (error) => error.code === 'ANTHROPIC_TRUNCATED'
    );
  } finally {
    globalThis.fetch = previousFetch;
    restoreEnv(env);
    await restoreFile(USAGE_STATE, usageBefore);
    await restoreFile(USAGE_FILE, jsonlBefore);
  }
});

test('runAiTask rejects Anthropic output that violates the original schema constraints', async () => {
  const env = saveEnv('ANTHROPIC_API_KEY');
  process.env.ANTHROPIC_API_KEY = 'test-anthropic-key';
  const previousFetch = globalThis.fetch;
  const usageBefore = await snap(USAGE_STATE);
  const jsonlBefore = await snap(USAGE_FILE);
  try {
    globalThis.fetch = async () => anthropicResponse({ items: [{ index: 0, relevance: 101 }] });
    const account = { ai: { tasks: { 'research-triage': { providers: ['anthropic'] } }, allowFallback: false }, budgets: { enabled: true, anthropicCallsPerDay: 10 } };
    await assert.rejects(
      runAiTask('anthropic-acct', account, 'research-triage', { system: 's', user: 'u', schema: TRIAGE_LIKE_SCHEMA }),
      (error) => error.code === 'ANTHROPIC_SCHEMA_VALIDATION'
    );
  } finally {
    globalThis.fetch = previousFetch;
    restoreEnv(env);
    await restoreFile(USAGE_STATE, usageBefore);
    await restoreFile(USAGE_FILE, jsonlBefore);
  }
});

test('runAiTask with allowFallback:false throws on the first provider failure instead of trying the next one', async () => {
  const env = saveEnv('GROQ_API_KEY', 'OPENAI_API_KEY');
  delete process.env.GROQ_API_KEY;
  process.env.OPENAI_API_KEY = 'test-openai-key';
  try {
    const account = { ai: { allowFallback: false }, budgets: { enabled: true } };
    await assert.rejects(
      runAiTask('acct', account, 'research-triage', { system: 's', user: 'u', schema: { type: 'object' } }),
      /GROQ_API_KEY/
    );
  } finally { restoreEnv(env); }
});

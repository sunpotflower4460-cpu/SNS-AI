import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { generatePost, generateTrendBrief, isProviderFailoverError } from '../src/lib/openai.mjs';
import { usageToday } from '../src/ops/budget.mjs';

// Phase 3 coverage: OpenAI is the preferred generation transport, but a credits/quota/rate
// failure re-serves the same call once on the Anthropic transport instead of killing the slot
// (the 2026-12-07 evening failure: "You have no credits remaining" while a funded Claude key sat
// unused). Search-REQUIRED calls (trend brief) never fail over; the Anthropic budget guard still
// applies to failed-over calls; a missing Anthropic key re-throws the original OpenAI error.

const USAGE_STATE = fileURLToPath(new URL('../data/usage-state.json', import.meta.url));
const USAGE_FILE = fileURLToPath(new URL('../data/usage.jsonl', import.meta.url));

function saveEnv(...names) { return Object.fromEntries(names.map((n) => [n, process.env[n]])); }
function restoreEnv(saved) { for (const [n, v] of Object.entries(saved)) v === undefined ? delete process.env[n] : process.env[n] = v; }
async function snap(path) { try { return { exists: true, bytes: await readFile(path) }; } catch (e) { if (e.code === 'ENOENT') return { exists: false }; throw e; } }
async function restoreFile(path, saved) { if (!saved.exists) return rm(path, { force: true }); await writeFile(path, saved.bytes); }

function candidateFixture(text) {
  return {
    text, mediaPrompt: '', rationale: 'failover coverage', spreadPotential: 55, noveltyPotential: 52,
    sourceUrl: null,
    features: { topic: 'Wave Theory', angle: 'angle', hook: 'statement', emotion: 'neutral', format: 'short', cta: 'none', mediaDecision: 'none', trendUsed: false }
  };
}

function generationAccount(overrides = {}) {
  return {
    platform: 'x', enabled: true, mode: 'auto', credentialKey: 'failover-x', displayName: 'Failover X',
    profile: { identity: 'test', goal: 'test', audience: 'test', topics: ['test'], style: ['clear'], avoid: [] },
    instructions: 'Generate one test post.',
    generation: { model: 'gpt-5', maxChars: 280, historyWindow: 5, duplicateThreshold: 0.72, maxAttempts: 3, candidateCount: 1, maxOutputTokens: 1000 },
    safety: { moderation: false, maxPostsPerDay: 10, minMinutesBetweenPosts: 0, maxLinks: 1, maxHashtags: 4, anomalyBrake: { enabled: false } },
    analytics: { enabled: false }, learning: { enabled: false },
    research: { webSearch: false, trendIntelligence: false },
    budgets: { enabled: true, openaiCallsPerDay: 10, webSearchCallsPerDay: 10, anthropicCallsPerDay: 10 },
    experiments: { enabled: false }, media: { strategy: 'none', type: 'image' },
    ai: { anthropicModel: 'claude-haiku-5-5' },
    ...overrides
  };
}

const OPENAI_ROUTE = { tier: 'balanced', provider: 'openai', model: 'gpt-6-luna', reasons: [] };

function anthropicResponse(payload) {
  return new Response(JSON.stringify({
    content: [{ type: 'text', text: typeof payload === 'string' ? payload : JSON.stringify(payload) }],
    stop_reason: 'end_turn'
  }), { status: 200, headers: { 'content-type': 'application/json' } });
}

function openAiErrorResponse(status, message, code) {
  return new Response(JSON.stringify({ error: { message, ...(code ? { code } : {}) } }), { status, headers: { 'content-type': 'application/json' } });
}

async function withUsageSnapshots(fn) {
  const usageBefore = await snap(USAGE_STATE);
  const jsonlBefore = await snap(USAGE_FILE);
  try { return await fn(); } finally {
    await restoreFile(USAGE_STATE, usageBefore);
    await restoreFile(USAGE_FILE, jsonlBefore);
  }
}

test('isProviderFailoverError classifies credits/quota/rate failures only', () => {
  const withStatus = (status, message = 'x', body) => { const e = new Error(message); e.status = status; if (body) e.body = body; return e; };
  assert.equal(isProviderFailoverError(withStatus(402, 'Payment required')), true);
  assert.equal(isProviderFailoverError(withStatus(429, 'Too many requests')), true);
  assert.equal(isProviderFailoverError(withStatus(400, 'bad request', { error: { code: 'insufficient_quota' } })), true);
  assert.equal(isProviderFailoverError(withStatus(403, 'You have no credits remaining')), true);
  assert.equal(isProviderFailoverError(withStatus(400, 'Invalid schema for response_format')), false);
  assert.equal(isProviderFailoverError(withStatus(401, 'Incorrect API key provided')), false);
  const budget = new Error('Daily openai budget exhausted for x: 10/10.'); budget.code = 'BUDGET_EXHAUSTED';
  assert.equal(isProviderFailoverError(budget), false, 'local budget exhaustion never re-routes');
  assert.equal(isProviderFailoverError(new Error('fetch failed')), false);
});

test('generatePost fails over to Anthropic when OpenAI reports no credits (web search on, production shape)', async () => {
  const env = saveEnv('ANTHROPIC_API_KEY', 'OPENAI_API_KEY');
  process.env.ANTHROPIC_API_KEY = 'test-anthropic-key';
  process.env.OPENAI_API_KEY = 'test-openai-key';
  const previousFetch = globalThis.fetch;
  try {
    await withUsageSnapshots(async () => {
      const calls = [];
      globalThis.fetch = async (url) => {
        calls.push(String(url));
        if (String(url).startsWith('https://api.openai.com/')) return openAiErrorResponse(403, 'You have no credits remaining', 'insufficient_quota');
        if (String(url) === 'https://api.anthropic.com/v1/messages') return anthropicResponse({ candidates: [candidateFixture('Served by Claude after the OpenAI credits failure.')] });
        throw new Error(`unexpected fetch ${url}`);
      };
      const account = generationAccount({ research: { webSearch: true, trendIntelligence: false } });
      const result = await generatePost('failover-x', account, [], { route: OPENAI_ROUTE });
      assert.equal(result.text, 'Served by Claude after the OpenAI credits failure.');
      assert.equal(result.route.provider, 'openai', 'the resolved route stays on record');
      assert.equal(result.route.effectiveProvider, 'anthropic');
      assert.equal(result.route.failover, true);
      assert.equal(result.model, 'claude-haiku-5-5');
      assert.deepEqual(result.sources, [], 'a search-less failover returns no citations');
      assert.equal(await usageToday('failover-x', account, 'anthropic'), 1);
      const rows = (await readFile(USAGE_FILE, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
      const failoverRow = rows.find((row) => row.kind === 'anthropic' && row.operation === 'post-generation');
      assert.ok(failoverRow, 'the anthropic usage row exists');
      assert.equal(failoverRow.failover, true, 'the ledger marks the call as a failover');
      assert.equal(failoverRow.failoverFrom, 'openai');
      assert.ok(calls.some((url) => url.startsWith('https://api.openai.com/')), 'OpenAI was tried first');
    });
  } finally {
    globalThis.fetch = previousFetch;
    restoreEnv(env);
  }
});

test('generatePost does not fail over on a non-eligible OpenAI error', async () => {
  const env = saveEnv('ANTHROPIC_API_KEY', 'OPENAI_API_KEY');
  process.env.ANTHROPIC_API_KEY = 'test-anthropic-key';
  process.env.OPENAI_API_KEY = 'test-openai-key';
  const previousFetch = globalThis.fetch;
  try {
    await withUsageSnapshots(async () => {
      let anthropicCalls = 0;
      globalThis.fetch = async (url) => {
        if (String(url).startsWith('https://api.openai.com/')) return openAiErrorResponse(401, 'Incorrect API key provided');
        anthropicCalls += 1;
        return anthropicResponse({ candidates: [candidateFixture('must never be served')] });
      };
      const account = generationAccount();
      await assert.rejects(() => generatePost('failover-x', account, [], { route: OPENAI_ROUTE }), /Incorrect API key/);
      assert.equal(anthropicCalls, 0);
      assert.equal(await usageToday('failover-x', account, 'anthropic'), 0);
    });
  } finally {
    globalThis.fetch = previousFetch;
    restoreEnv(env);
  }
});

test('generatePost failover respects the Anthropic daily budget instead of re-routing around it', async () => {
  const env = saveEnv('ANTHROPIC_API_KEY', 'OPENAI_API_KEY');
  process.env.ANTHROPIC_API_KEY = 'test-anthropic-key';
  process.env.OPENAI_API_KEY = 'test-openai-key';
  const previousFetch = globalThis.fetch;
  try {
    await withUsageSnapshots(async () => {
      let anthropicCalls = 0;
      globalThis.fetch = async (url) => {
        if (String(url).startsWith('https://api.openai.com/')) return openAiErrorResponse(429, 'Rate limit reached');
        anthropicCalls += 1;
        return anthropicResponse({ candidates: [candidateFixture('must never be served')] });
      };
      const account = generationAccount({ budgets: { enabled: true, openaiCallsPerDay: 10, webSearchCallsPerDay: 10, anthropicCallsPerDay: 0 } });
      await assert.rejects(
        () => generatePost('failover-x', account, [], { route: OPENAI_ROUTE }),
        (error) => error?.code === 'BUDGET_EXHAUSTED'
      );
      assert.equal(anthropicCalls, 0, 'budget exhaustion stops the failover before any Anthropic API call');
    });
  } finally {
    globalThis.fetch = previousFetch;
    restoreEnv(env);
  }
});

test('generatePost failover with no Anthropic key re-throws the original OpenAI error', async () => {
  const env = saveEnv('ANTHROPIC_API_KEY', 'OPENAI_API_KEY');
  delete process.env.ANTHROPIC_API_KEY;
  process.env.OPENAI_API_KEY = 'test-openai-key';
  const previousFetch = globalThis.fetch;
  try {
    await withUsageSnapshots(async () => {
      globalThis.fetch = async (url) => {
        if (String(url).startsWith('https://api.openai.com/')) return openAiErrorResponse(403, 'You have no credits remaining', 'insufficient_quota');
        throw new Error(`unexpected fetch ${url}`);
      };
      const account = generationAccount();
      await assert.rejects(() => generatePost('failover-x', account, [], { route: OPENAI_ROUTE }), /no credits remaining/);
      assert.equal(await usageToday('failover-x', account, 'anthropic'), 0, 'a missing key consumes no Anthropic budget');
    });
  } finally {
    globalThis.fetch = previousFetch;
    restoreEnv(env);
  }
});

test('generateTrendBrief never fails over: live search + citations are the product', async () => {
  const env = saveEnv('ANTHROPIC_API_KEY', 'OPENAI_API_KEY');
  process.env.ANTHROPIC_API_KEY = 'test-anthropic-key';
  process.env.OPENAI_API_KEY = 'test-openai-key';
  const previousFetch = globalThis.fetch;
  try {
    await withUsageSnapshots(async () => {
      let anthropicCalls = 0;
      globalThis.fetch = async (url) => {
        if (String(url).startsWith('https://api.openai.com/')) return openAiErrorResponse(403, 'You have no credits remaining', 'insufficient_quota');
        anthropicCalls += 1;
        return anthropicResponse({ summary: 'x', items: [] });
      };
      const account = generationAccount({ research: { webSearch: true, trendIntelligence: true, model: 'gpt-5.6-luna' } });
      await assert.rejects(() => generateTrendBrief('failover-x', account), /no credits remaining/);
      assert.equal(anthropicCalls, 0);
    });
  } finally {
    globalThis.fetch = previousFetch;
    restoreEnv(env);
  }
});

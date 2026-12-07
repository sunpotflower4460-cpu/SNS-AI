import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { generatePost, generateTrendBrief } from '../src/lib/openai.mjs';
import { anthropicGenerationRequest, __test as anthropicLibTest } from '../src/lib/anthropic.mjs';
import { naturalizationSettings, naturalizeDraft } from '../src/content/naturalize.mjs';
import { usageToday } from '../src/ops/budget.mjs';

// Phase 2 coverage: the main generation path (generatePost / generateTrendBrief / naturalize)
// honours the resolved route's provider. Anthropic serves search-free generation and the
// naturalization deep review; search-bearing calls stay on OpenAI; a missing key degrades to
// OpenAI without consuming Anthropic budget; an exhausted Anthropic budget fails BEFORE any API
// call and never silently re-routes.

const USAGE_STATE = fileURLToPath(new URL('../data/usage-state.json', import.meta.url));
const USAGE_FILE = fileURLToPath(new URL('../data/usage.jsonl', import.meta.url));

function saveEnv(...names) { return Object.fromEntries(names.map((n) => [n, process.env[n]])); }
function restoreEnv(saved) { for (const [n, v] of Object.entries(saved)) v === undefined ? delete process.env[n] : process.env[n] = v; }
async function snap(path) { try { return { exists: true, bytes: await readFile(path) }; } catch (e) { if (e.code === 'ENOENT') return { exists: false }; throw e; } }
async function restoreFile(path, saved) { if (!saved.exists) return rm(path, { force: true }); await writeFile(path, saved.bytes); }

function candidateFixture(text) {
  return {
    text, mediaPrompt: '', rationale: 'anthropic generation coverage', spreadPotential: 55, noveltyPotential: 52,
    sourceUrl: null,
    features: { topic: 'Wave Theory', angle: 'angle', hook: 'statement', emotion: 'neutral', format: 'short', cta: 'none', mediaDecision: 'none', trendUsed: false }
  };
}

function generationAccount(overrides = {}) {
  return {
    platform: 'x', enabled: true, mode: 'auto', credentialKey: 'anthropic-gen-x', displayName: 'Anthropic Gen X',
    profile: { identity: 'test', goal: 'test', audience: 'test', topics: ['test'], style: ['clear'], avoid: [] },
    instructions: 'Generate one test post.',
    generation: { model: 'gpt-5', maxChars: 280, historyWindow: 5, duplicateThreshold: 0.72, maxAttempts: 3, candidateCount: 1, maxOutputTokens: 1000 },
    safety: { moderation: false, maxPostsPerDay: 10, minMinutesBetweenPosts: 0, maxLinks: 1, maxHashtags: 4, anomalyBrake: { enabled: false } },
    analytics: { enabled: false }, learning: { enabled: false },
    research: { webSearch: false, trendIntelligence: false },
    budgets: { enabled: true, openaiCallsPerDay: 10, webSearchCallsPerDay: 10, anthropicCallsPerDay: 10 },
    experiments: { enabled: false }, media: { strategy: 'none', type: 'image' },
    ...overrides
  };
}

const ANTHROPIC_ROUTE = { tier: 'high', provider: 'anthropic', model: 'claude-sonnet-5-5', reasons: [] };

function anthropicResponse(payload, { stopReason = 'end_turn' } = {}) {
  return new Response(JSON.stringify({
    content: [{ type: 'text', text: typeof payload === 'string' ? payload : JSON.stringify(payload) }],
    stop_reason: stopReason
  }), { status: 200, headers: { 'content-type': 'application/json' } });
}

function openAiCandidatesResponse(candidates) {
  return new Response(JSON.stringify({ output_text: JSON.stringify({ candidates }) }), { status: 200, headers: { 'content-type': 'application/json' } });
}

test('generatePost serves an Anthropic route through the Messages API with a sanitized schema and an 8192 token floor', async () => {
  const env = saveEnv('ANTHROPIC_API_KEY', 'OPENAI_API_KEY');
  process.env.ANTHROPIC_API_KEY = 'test-anthropic-key';
  delete process.env.OPENAI_API_KEY;
  const previousFetch = globalThis.fetch;
  const usageBefore = await snap(USAGE_STATE);
  const jsonlBefore = await snap(USAGE_FILE);
  try {
    let seenBody = null;
    globalThis.fetch = async (url, options = {}) => {
      assert.equal(String(url), 'https://api.anthropic.com/v1/messages');
      assert.equal(options.headers['x-api-key'], 'test-anthropic-key');
      seenBody = JSON.parse(String(options.body));
      return anthropicResponse({ candidates: [candidateFixture('Wave Theory turns wavetables into MIDI melodies.')] });
    };
    const account = generationAccount();
    const result = await generatePost('anthropic-gen-x', account, [], { route: ANTHROPIC_ROUTE });
    assert.equal(result.text, 'Wave Theory turns wavetables into MIDI melodies.');
    assert.equal(result.route.provider, 'anthropic');
    assert.equal(result.route.effectiveProvider, 'anthropic');
    assert.equal(result.model, 'claude-sonnet-5-5');
    assert.equal(seenBody.model, 'claude-sonnet-5-5');
    assert.ok(seenBody.max_tokens >= 8192, `generation max_tokens must never drop below the 8192 floor, got ${seenBody.max_tokens}`);
    assert.equal(seenBody.output_config.format.type, 'json_schema');
    assert.equal(seenBody.output_config.format.schema.properties.candidates.maxItems, undefined, 'maxItems is stripped before sending');
    assert.equal(seenBody.output_config.format.schema.properties.candidates.items.properties.spreadPotential.minimum, undefined, 'minimum is stripped before sending');
    assert.equal(await usageToday('anthropic-gen-x', account, 'anthropic'), 1, 'the Anthropic call is charged to the anthropic budget kind');
    assert.equal(await usageToday('anthropic-gen-x', account, 'openai'), 0);
  } finally {
    globalThis.fetch = previousFetch;
    restoreEnv(env);
    await restoreFile(USAGE_STATE, usageBefore);
    await restoreFile(USAGE_FILE, jsonlBefore);
  }
});

test('generatePost reports the Claude model the transport actually resolved when the route names none', async () => {
  const env = saveEnv('ANTHROPIC_API_KEY', 'ANTHROPIC_MODEL');
  process.env.ANTHROPIC_API_KEY = 'test-anthropic-key';
  delete process.env.ANTHROPIC_MODEL;
  const previousFetch = globalThis.fetch;
  const usageBefore = await snap(USAGE_STATE);
  const jsonlBefore = await snap(USAGE_FILE);
  try {
    let seenBody = null;
    globalThis.fetch = async (url, options = {}) => {
      assert.equal(String(url), 'https://api.anthropic.com/v1/messages');
      seenBody = JSON.parse(String(options.body));
      return anthropicResponse({ candidates: [candidateFixture('Model reporting follows the transport.')] });
    };
    const account = generationAccount({ ai: { anthropicModel: 'claude-haiku-5-5' } });
    // Route with a provider but no model: resolveGenerationModel fills the placeholder with the
    // OpenAI generation model, and the audit fields must NOT report that placeholder - the
    // transport actually called the account's configured Claude model.
    const result = await generatePost('anthropic-gen-x', account, [], { route: { tier: 'high', provider: 'anthropic', reasons: [] } });
    assert.equal(seenBody.model, 'claude-haiku-5-5');
    assert.equal(result.model, 'claude-haiku-5-5');
    assert.equal(result.route.model, 'claude-haiku-5-5');
    assert.equal(result.route.effectiveProvider, 'anthropic');
  } finally {
    globalThis.fetch = previousFetch;
    restoreEnv(env);
    await restoreFile(USAGE_STATE, usageBefore);
    await restoreFile(USAGE_FILE, jsonlBefore);
  }
});

test('generatePost falls back to OpenAI when the Anthropic key is missing, without consuming Anthropic budget', async () => {
  const env = saveEnv('ANTHROPIC_API_KEY', 'OPENAI_API_KEY');
  delete process.env.ANTHROPIC_API_KEY;
  process.env.OPENAI_API_KEY = 'test-openai-key';
  const previousFetch = globalThis.fetch;
  const usageBefore = await snap(USAGE_STATE);
  const jsonlBefore = await snap(USAGE_FILE);
  try {
    const urls = [];
    globalThis.fetch = async (url) => {
      urls.push(String(url));
      return openAiCandidatesResponse([candidateFixture('Fallback generation still produces a post.')]);
    };
    const account = generationAccount();
    const result = await generatePost('anthropic-gen-x', account, [], { route: ANTHROPIC_ROUTE });
    assert.equal(result.text, 'Fallback generation still produces a post.');
    assert.deepEqual(urls, ['https://api.openai.com/v1/responses'], 'the Anthropic endpoint is never called without a key');
    assert.equal(result.route.provider, 'anthropic', 'the resolved route is still reported honestly');
    assert.equal(result.route.effectiveProvider, 'openai');
    assert.equal(result.model, 'gpt-5', 'the OpenAI fallback uses the account OpenAI generation model, never the Claude id');
    assert.equal(await usageToday('anthropic-gen-x', account, 'anthropic'), 0, 'a missing key must not consume budget');
    assert.equal(await usageToday('anthropic-gen-x', account, 'openai'), 1);
  } finally {
    globalThis.fetch = previousFetch;
    restoreEnv(env);
    await restoreFile(USAGE_STATE, usageBefore);
    await restoreFile(USAGE_FILE, jsonlBefore);
  }
});

test('generatePost keeps web-search generation on OpenAI even for an Anthropic route', async () => {
  const env = saveEnv('ANTHROPIC_API_KEY', 'OPENAI_API_KEY');
  process.env.ANTHROPIC_API_KEY = 'test-anthropic-key';
  process.env.OPENAI_API_KEY = 'test-openai-key';
  const previousFetch = globalThis.fetch;
  const usageBefore = await snap(USAGE_STATE);
  const jsonlBefore = await snap(USAGE_FILE);
  try {
    let seenBody = null;
    globalThis.fetch = async (url, options = {}) => {
      assert.equal(String(url), 'https://api.openai.com/v1/responses', 'search + citations stay on the OpenAI transport');
      seenBody = JSON.parse(String(options.body));
      return openAiCandidatesResponse([candidateFixture('Researched post with a verified source.')]);
    };
    const account = generationAccount({ research: { webSearch: true, trendIntelligence: false } });
    const result = await generatePost('anthropic-gen-x', account, [], { route: ANTHROPIC_ROUTE });
    assert.equal(result.text, 'Researched post with a verified source.');
    assert.ok(Array.isArray(seenBody.tools) && seenBody.tools[0].type === 'web_search', 'the search tool is still attached');
    assert.equal(seenBody.model, 'gpt-5', 'the Claude model id never leaks into an OpenAI request');
    assert.equal(result.route.effectiveProvider, 'openai');
    assert.equal(await usageToday('anthropic-gen-x', account, 'anthropic'), 0);
  } finally {
    globalThis.fetch = previousFetch;
    restoreEnv(env);
    await restoreFile(USAGE_STATE, usageBefore);
    await restoreFile(USAGE_FILE, jsonlBefore);
  }
});

test('generatePost fails before any API call when the Anthropic daily budget is exhausted', async () => {
  const env = saveEnv('ANTHROPIC_API_KEY', 'OPENAI_API_KEY');
  process.env.ANTHROPIC_API_KEY = 'test-anthropic-key';
  process.env.OPENAI_API_KEY = 'test-openai-key';
  const previousFetch = globalThis.fetch;
  const usageBefore = await snap(USAGE_STATE);
  const jsonlBefore = await snap(USAGE_FILE);
  try {
    let calls = 0;
    globalThis.fetch = async () => { calls += 1; return anthropicResponse({ candidates: [] }); };
    const account = generationAccount({ budgets: { enabled: true, anthropicCallsPerDay: 0, openaiCallsPerDay: 10 } });
    await assert.rejects(
      generatePost('anthropic-gen-x', account, [], { route: ANTHROPIC_ROUTE }),
      (error) => error.code === 'BUDGET_EXHAUSTED' && error.kind === 'anthropic'
    );
    assert.equal(calls, 0, 'an exhausted budget blocks the call before it is made, and never re-routes to OpenAI');
  } finally {
    globalThis.fetch = previousFetch;
    restoreEnv(env);
    await restoreFile(USAGE_STATE, usageBefore);
    await restoreFile(USAGE_FILE, jsonlBefore);
  }
});

test('generatePost retries Anthropic truncation, invalid JSON and schema violations within the attempts budget', async () => {
  const env = saveEnv('ANTHROPIC_API_KEY');
  process.env.ANTHROPIC_API_KEY = 'test-anthropic-key';
  const previousFetch = globalThis.fetch;
  const usageBefore = await snap(USAGE_STATE);
  const jsonlBefore = await snap(USAGE_FILE);
  const account = generationAccount();
  const good = { candidates: [candidateFixture('Recovered after a bad first reply.')] };
  try {
    // Truncated first reply, valid second.
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      return calls === 1 ? anthropicResponse(good, { stopReason: 'max_tokens' }) : anthropicResponse(good);
    };
    const recovered = await generatePost('anthropic-gen-x', account, [], { route: ANTHROPIC_ROUTE });
    assert.equal(recovered.text, 'Recovered after a bad first reply.');
    assert.equal(calls, 2);

    // Invalid JSON first reply, valid second.
    calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      return calls === 1 ? anthropicResponse('this is not json') : anthropicResponse(good);
    };
    const recoveredJson = await generatePost('anthropic-gen-x', account, [], { route: ANTHROPIC_ROUTE });
    assert.equal(recoveredJson.text, 'Recovered after a bad first reply.');
    assert.equal(calls, 2);

    // Schema-violating first reply (spreadPotential above the stripped maximum), valid second.
    calls = 0;
    const violating = { candidates: [{ ...candidateFixture('Over-scored candidate.'), spreadPotential: 101 }] };
    globalThis.fetch = async () => {
      calls += 1;
      return calls === 1 ? anthropicResponse(violating) : anthropicResponse(good);
    };
    const recoveredSchema = await generatePost('anthropic-gen-x', account, [], { route: ANTHROPIC_ROUTE });
    assert.equal(recoveredSchema.text, 'Recovered after a bad first reply.');
    assert.equal(calls, 2, 'post-hoc schema validation rejects the violating reply and the attempt is retried');
  } finally {
    globalThis.fetch = previousFetch;
    restoreEnv(env);
    await restoreFile(USAGE_STATE, usageBefore);
    await restoreFile(USAGE_FILE, jsonlBefore);
  }
});

test('generateTrendBrief stays on OpenAI even when the account router names Anthropic', async () => {
  const env = saveEnv('ANTHROPIC_API_KEY', 'OPENAI_API_KEY');
  process.env.ANTHROPIC_API_KEY = 'test-anthropic-key';
  process.env.OPENAI_API_KEY = 'test-openai-key';
  const previousFetch = globalThis.fetch;
  const usageBefore = await snap(USAGE_STATE);
  const jsonlBefore = await snap(USAGE_FILE);
  try {
    globalThis.fetch = async (url, options = {}) => {
      assert.equal(String(url), 'https://api.openai.com/v1/responses');
      const body = JSON.parse(String(options.body));
      assert.equal(body.model, 'gpt-5.6-luna', 'the trend brief keeps its research model on the OpenAI transport');
      assert.ok(Array.isArray(body.tools), 'the trend brief keeps web search attached');
      return new Response(JSON.stringify({ output_text: JSON.stringify({ summary: 'quiet week', items: [] }) }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const account = generationAccount({
      research: { webSearch: true, trendIntelligence: true, model: 'gpt-5.6-luna' },
      ai: { router: { balanced: { provider: 'anthropic', model: 'claude-sonnet-5-5' } } },
      budgets: { enabled: false }
    });
    const brief = await generateTrendBrief('anthropic-gen-x', account);
    assert.equal(brief.summary, 'quiet week');
    assert.deepEqual(brief.items, []);
    assert.equal(brief.transportProvider, 'openai');
  } finally {
    globalThis.fetch = previousFetch;
    restoreEnv(env);
    await restoreFile(USAGE_STATE, usageBefore);
    await restoreFile(USAGE_FILE, jsonlBefore);
  }
});

test('anthropicGenerationRequest fails on a missing key before consuming budget or calling the API', async () => {
  const env = saveEnv('ANTHROPIC_API_KEY');
  delete process.env.ANTHROPIC_API_KEY;
  const previousFetch = globalThis.fetch;
  const usageBefore = await snap(USAGE_STATE);
  const jsonlBefore = await snap(USAGE_FILE);
  try {
    let calls = 0;
    globalThis.fetch = async () => { calls += 1; return anthropicResponse({}); };
    const account = generationAccount();
    await assert.rejects(
      anthropicGenerationRequest({ model: 'claude-sonnet-5-5', system: 's', user: 'u' }, { accountId: 'anthropic-gen-x', account, operation: 'post-generation' }),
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

test('Anthropic generation model resolution follows route model, account config, environment, then the Sonnet default', () => {
  const env = saveEnv('ANTHROPIC_MODEL');
  try {
    delete process.env.ANTHROPIC_MODEL;
    assert.equal(anthropicLibTest.resolveAnthropicGenerationModel({ ai: { anthropicModel: 'account-model' } }, 'claude-sonnet-5-5'), 'claude-sonnet-5-5');
    assert.equal(anthropicLibTest.resolveAnthropicGenerationModel({ ai: { anthropicModel: 'account-model' } }, 'gpt-6.1-sol'), 'account-model', 'a non-Claude model id is never sent to Anthropic');
    assert.equal(anthropicLibTest.resolveAnthropicGenerationModel({ ai: { anthropicModel: 'account-model' } }), 'account-model');
    process.env.ANTHROPIC_MODEL = 'env-model';
    assert.equal(anthropicLibTest.resolveAnthropicGenerationModel({ ai: {} }), 'env-model');
    delete process.env.ANTHROPIC_MODEL;
    assert.equal(anthropicLibTest.resolveAnthropicGenerationModel({}), 'claude-sonnet-5-5');
    assert.equal(anthropicLibTest.ANTHROPIC_MIN_MAX_TOKENS, 8192);
  } finally { restoreEnv(env); }
});

function naturalizeAccount(overrides = {}) {
  return {
    platform: 'x',
    generation: {
      maxChars: 280, duplicateThreshold: 0.72,
      naturalization: { enabled: true, deepReview: true, reviewAlways: true, provider: 'anthropic', ...overrides.naturalization }
    },
    ai: { anthropicModel: 'claude-haiku-5-5' },
    safety: { moderation: false, maxLinks: 4, maxHashtags: 4 },
    budgets: { enabled: true, anthropicCallsPerDay: 10, openaiCallsPerDay: 10 }
  };
}

test('naturalization settings default to OpenAI and resolve the Anthropic review model in Phase 1 priority order', () => {
  assert.equal(naturalizationSettings({ generation: { naturalization: {} } }).provider, 'openai');
  const anthropic = naturalizationSettings({
    generation: { naturalization: { provider: 'anthropic', model: 'claude-haiku-5-5' } },
    ai: { anthropicModel: 'claude-sonnet-5-5' }
  });
  assert.equal(anthropic.provider, 'anthropic');
  assert.equal(anthropic.anthropicModel, 'claude-haiku-5-5', 'an explicit Claude naturalization model wins');
  const fromAccount = naturalizationSettings({
    generation: { naturalization: { provider: 'anthropic', model: 'gpt-6-luna' } },
    ai: { anthropicModel: 'claude-haiku-5-5' }
  });
  assert.equal(fromAccount.anthropicModel, 'claude-haiku-5-5', 'a non-Claude model id falls through to the account Anthropic model');
});

test('naturalizeDraft runs the deep review on Anthropic when the account opts in', async () => {
  const env = saveEnv('ANTHROPIC_API_KEY', 'OPENAI_API_KEY');
  process.env.ANTHROPIC_API_KEY = 'test-anthropic-key';
  delete process.env.OPENAI_API_KEY;
  const previousFetch = globalThis.fetch;
  const usageBefore = await snap(USAGE_STATE);
  const jsonlBefore = await snap(USAGE_FILE);
  try {
    let seenBody = null;
    globalThis.fetch = async (url, options = {}) => {
      assert.equal(String(url), 'https://api.anthropic.com/v1/messages');
      seenBody = JSON.parse(String(options.body));
      return anthropicResponse({
        action: 'light_edit', naturalnessScore: 60, aiPatternRisk: 55, voiceFitScore: 82,
        issues: ['文末のリズムが均一'], editedText: '新しいサンプラー触った。録り逃しがない。作業の流れが止まらないのがいい。', reason: 'AI markers found; light polish applied'
      });
    };
    const account = naturalizeAccount();
    const result = await naturalizeDraft('anthropic-nat-x', account, {
      text: '新しいサンプラー触った。録り逃しがなくて、作業の流れが止まらないのがいい。',
      features: {}
    }, { history: [] });
    assert.equal(result.naturalization.applied, true);
    assert.equal(result.text, '新しいサンプラー触った。録り逃しがない。作業の流れが止まらないのがいい。');
    assert.equal(seenBody.model, 'claude-haiku-5-5');
    assert.equal(seenBody.output_config.format.schema.properties.naturalnessScore.minimum, undefined, 'minimum is stripped before sending');
    assert.equal(seenBody.output_config.format.schema.properties.issues.maxItems, undefined, 'maxItems is stripped before sending');
    assert.equal(await usageToday('anthropic-nat-x', account, 'anthropic'), 1);
  } finally {
    globalThis.fetch = previousFetch;
    restoreEnv(env);
    await restoreFile(USAGE_STATE, usageBefore);
    await restoreFile(USAGE_FILE, jsonlBefore);
  }
});

test('naturalizeDraft preserves the original draft when the Anthropic review is unavailable', async () => {
  const env = saveEnv('ANTHROPIC_API_KEY');
  delete process.env.ANTHROPIC_API_KEY;
  const previousFetch = globalThis.fetch;
  const usageBefore = await snap(USAGE_STATE);
  const jsonlBefore = await snap(USAGE_FILE);
  try {
    let calls = 0;
    globalThis.fetch = async () => { calls += 1; throw new Error('unexpected network call'); };
    const original = '新しいサンプラー触った。録り逃しがなくて、作業の流れが止まらないのがいい。';
    const missingKey = await naturalizeDraft('anthropic-nat-x', naturalizeAccount(), { text: original, features: {} }, { history: [] });
    assert.equal(calls, 0, 'a missing key fails before any network call');
    assert.equal(missingKey.text, original);
    assert.equal(missingKey.naturalization.applied, false);
    assert.equal(missingKey.naturalization.fallback, true);
  } finally {
    globalThis.fetch = previousFetch;
    restoreEnv(env);
    await restoreFile(USAGE_STATE, usageBefore);
    await restoreFile(USAGE_FILE, jsonlBefore);
  }
});

test('naturalizeDraft preserves the original draft when the Anthropic budget is exhausted', async () => {
  const env = saveEnv('ANTHROPIC_API_KEY');
  process.env.ANTHROPIC_API_KEY = 'test-anthropic-key';
  const previousFetch = globalThis.fetch;
  const usageBefore = await snap(USAGE_STATE);
  const jsonlBefore = await snap(USAGE_FILE);
  try {
    let calls = 0;
    globalThis.fetch = async () => { calls += 1; return anthropicResponse({}); };
    const account = naturalizeAccount();
    account.budgets = { enabled: true, anthropicCallsPerDay: 0, openaiCallsPerDay: 10 };
    const original = '新しいサンプラー触った。録り逃しがなくて、作業の流れが止まらないのがいい。';
    const result = await naturalizeDraft('anthropic-nat-x', account, { text: original, features: {} }, { history: [] });
    assert.equal(calls, 0, 'an exhausted Anthropic budget blocks the review before the API call');
    assert.equal(result.text, original);
    assert.equal(result.naturalization.applied, false);
    assert.equal(result.naturalization.fallback, true);
  } finally {
    globalThis.fetch = previousFetch;
    restoreEnv(env);
    await restoreFile(USAGE_STATE, usageBefore);
    await restoreFile(USAGE_FILE, jsonlBefore);
  }
});

#!/usr/bin/env node
// Article-draft generation step for the blog/note pipeline: research brief -> one draft ->
// generator-side self-check -> article-queue/<blog>/<date>-<slug>/{draft.md, meta.json}.
// GENERATION AND FILE SAVE ONLY. This module must never import or call any publish/post
// provider (no Blogger / note API): editing, fact-checking and the quality gate happen
// outside this repository's automation (Muse), and only gate-passed articles are published
// through the existing routes. See docs/article-quality-gate.md and article-queue/README.md.
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateTrendBrief, openaiRequest, outputText, parseJsonText } from '../lib/openai.mjs';
import { localDateKey } from '../lib/schedule.mjs';
import { loadBudgetSnapshot, preflightPaidGeneration } from '../budget/preflight.mjs';
import { constrainRouteForBudget } from '../ai/router.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
export const QUEUE_DIR = join(ROOT, 'article-queue');
const CONFIG_FILE = join(ROOT, 'config/blogs.json');
const FORBIDDEN_MODEL = /astra|gpt-5\.6/i;

const DRAFT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['title', 'title_alternatives', 'search_description', 'body_markdown', 'internal_links', 'labels', 'permalink', 'image_alt'],
  properties: {
    title: { type: 'string' },
    title_alternatives: { type: 'array', maxItems: 2, items: { type: 'string' } },
    search_description: { type: 'string' },
    body_markdown: { type: 'string' },
    internal_links: {
      type: 'array',
      maxItems: 5,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['title', 'reason'],
        properties: { title: { type: 'string' }, reason: { type: 'string' } }
      }
    },
    labels: { type: 'array', maxItems: 2, items: { type: 'string' } },
    permalink: { type: 'string' },
    image_alt: { type: 'string' }
  }
};

const SELF_CHECK_ITEM = {
  type: 'object',
  additionalProperties: false,
  required: ['result', 'note'],
  properties: { result: { type: 'string', enum: ['pass', 'warn', 'fail'] }, note: { type: 'string' } }
};
const SELF_CHECK_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['items', 'summary'],
  properties: {
    items: {
      type: 'object',
      additionalProperties: false,
      required: ['sources_attached', 'decision_materials', 'unique_angle', 'thin_risk', 'no_fabricated_experience', 'duplication_risk', 'expectation_control', 'meta_completeness'],
      properties: {
        sources_attached: SELF_CHECK_ITEM,
        decision_materials: SELF_CHECK_ITEM,
        unique_angle: SELF_CHECK_ITEM,
        thin_risk: SELF_CHECK_ITEM,
        no_fabricated_experience: SELF_CHECK_ITEM,
        duplication_risk: SELF_CHECK_ITEM,
        expectation_control: SELF_CHECK_ITEM,
        meta_completeness: SELF_CHECK_ITEM
      }
    },
    summary: { type: 'string' }
  }
};

function assertAllowedModel(generation, model) {
  if (!generation.models?.allowed?.includes(model) || FORBIDDEN_MODEL.test(String(model))) {
    throw new Error(`Model "${model}" is not allowed for article drafts.`);
  }
}

export async function loadArticleConfig(file = CONFIG_FILE) {
  const config = JSON.parse(await readFile(file, 'utf8'));
  const generation = config.generation || {};
  for (const model of [generation.models?.standard, generation.models?.hard, ...(generation.models?.allowed || [])]) {
    assertAllowedModel(generation, model);
  }
  if (!config.blogs || !Object.keys(config.blogs).length) throw new Error('config/blogs.json has no blog definitions.');
  return config;
}

// The pseudo "account" gives the existing budget counters (src/ops/budget.mjs) a stable key and
// limits, so article-draft calls are counted and capped exactly like every other OpenAI call in
// this repository. It also carries the blog's profile into the shared research helpers
// (generateTrendBrief reads account.profile / account.instructions / account.platform).
function budgetAccount(config, blog) {
  const { models, budgets } = config.generation;
  return {
    schedule: { timezone: 'Asia/Tokyo' },
    budgets: { ...budgets },
    ai: { openaiTriageModel: models.standard },
    generation: { model: models.standard, maxOutputTokens: config.generation.maxOutputTokens?.draft || 12000 },
    research: { model: models.standard, webSearch: true },
    platform: blog.platform,
    profile: { topics: blog.labels || [], audience: '', identity: blog.name || '' },
    instructions: ''
  };
}

export function chooseModel(config, { hard = false, budgetState = 'healthy' } = {}) {
  const { models } = config.generation;
  const wanted = hard
    ? { tier: 'high', provider: 'openai', model: models.hard }
    : { tier: 'balanced', provider: 'openai', model: models.standard };
  // Same downgrade rule as the router: conservative/critical budget states never use the high tier.
  const route = constrainRouteForBudget(wanted, budgetState, budgetAccount(config, { platform: 'blogger', labels: [], name: '' }));
  if (route.allowed === false) throw new Error(`Budget governor blocked article-draft generation: ${route.constraintReason}.`);
  assertAllowedModel(config.generation, route.model);
  return route;
}

function jstIso(date) {
  return new Date(date.getTime() + 9 * 60 * 60 * 1000).toISOString().replace('Z', '+09:00');
}

function slugify(value, fallback) {
  const slug = String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/g, '');
  return slug || fallback;
}

async function readPrompt(name) {
  return readFile(new URL(`./prompts/${name}`, import.meta.url), 'utf8');
}

async function responsesCall({ config, account, model, system, user, maxOutputTokens, operation, schema = null, schemaName = null, webSearch = false }) {
  const body = {
    model, store: false, max_output_tokens: maxOutputTokens,
    input: [
      { role: 'system', content: [{ type: 'input_text', text: system }] },
      { role: 'user', content: [{ type: 'input_text', text: user }] }
    ]
  };
  if (schema) body.text = { format: { type: 'json_schema', name: schemaName, schema, strict: true } };
  if (webSearch) body.tools = [{ type: 'web_search', search_context_size: 'medium' }];
  const response = await openaiRequest('/responses', body, {
    accountId: config.generation.accountId, account, operation, retries: 1, webSearch
  });
  return { parsed: parseJsonText(outputText(response)), usage: response.usage || null, model: response.model || model };
}

// Step 1 (topic discovery, only when --topic is empty): reuse the existing research component
// (src/lib/openai.mjs generateTrendBrief, the same web-search brief the SNS pipeline uses) and
// rank its items against the blog's cluster plan. Returns up to `count` topic seeds.
async function discoverTopics({ config, account, blog, count }) {
  const brief = await generateTrendBrief(config.generation.accountId, account);
  const items = Array.isArray(brief?.items) ? brief.items : [];
  const ranked = [...items].sort((a, b) => ((b.relevance || 0) + (b.novelty || 0) - (b.risk || 0)) - ((a.relevance || 0) + (a.novelty || 0) - (a.risk || 0)));
  const seeds = ranked.slice(0, count).map((item) => ({ title: item.topic, angle: item.angle || item.whyNow || '' }));
  if (!seeds.length && blog.cluster?.pillar) seeds.push({ title: blog.cluster.pillar, angle: '' });
  return seeds;
}

// Step 2 (research brief): one web-search Responses call that gathers primary-source facts for
// the chosen topic. The draft step may only assert facts that appear here with a source id.
async function buildResearchBrief({ config, account, blog, type, seed, dateKey }) {
  const system = [
    'You build a research brief for one blog article. Use web search and prefer primary sources',
    '(official docs, vendor pages, public data) over summaries. Never invent a price, date,',
    'feature, or number. Return JSON only with this shape:',
    '{"topic": string, "angle": string, "angles": [string], "facts": [{"claim": string, "source_id": string}], "sources": [{"id": string, "title": string, "url": string}], "notes": string}',
    'Give every source an id like "S1", "S2", and tie each fact to one source id.'
  ].join(' ');
  const user = JSON.stringify({
    blog: { name: blog.name, platform: blog.platform, labels: blog.labels || [], cluster: blog.cluster || null },
    articleType: type,
    topic: seed.title,
    seedAngle: seed.angle || '',
    checkedDate: dateKey
  }, null, 2);
  const { parsed } = await responsesCall({
    config, account, model: config.generation.models.standard,
    system, user, maxOutputTokens: config.generation.maxOutputTokens?.brief || 4000,
    operation: 'article-research', webSearch: true
  });
  const sources = (Array.isArray(parsed?.sources) ? parsed.sources : [])
    .filter((source) => source && typeof source.url === 'string' && /^https:\/\//i.test(source.url))
    .map((source, index) => ({ id: String(source.id || `S${index + 1}`), title: String(source.title || source.url), url: source.url, checked_at: dateKey }));
  return {
    topic: String(parsed?.topic || seed.title),
    angle: String(parsed?.angle || seed.angle || ''),
    angles: Array.isArray(parsed?.angles) ? parsed.angles.map(String) : [],
    facts: (Array.isArray(parsed?.facts) ? parsed.facts : []).map((fact) => ({ claim: String(fact?.claim || ''), source_id: String(fact?.source_id || '') })).filter((fact) => fact.claim),
    sources,
    notes: String(parsed?.notes || '')
  };
}

// Past gate returns for this blog, fed back into the draft prompt so the same reason does not
// sink the next draft (the improvement loop from the design memo).
async function collectReturnedReasons(blogId) {
  const blogDir = join(QUEUE_DIR, blogId);
  if (!existsSync(blogDir)) return [];
  const reasons = [];
  for (const entry of await readdir(blogDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    try {
      const meta = JSON.parse(await readFile(join(blogDir, entry.name, 'meta.json'), 'utf8'));
      for (const gate of Array.isArray(meta.gate) ? meta.gate : []) {
        if (gate?.result === 'returned') reasons.push({ code: gate.reason_code || 'unknown', note: gate.note || '' });
      }
    } catch { /* an unreadable queue entry must not block generation */ }
  }
  return reasons.slice(-5);
}

async function publishedTitles() {
  try {
    const index = JSON.parse(await readFile(join(QUEUE_DIR, 'published-index.json'), 'utf8'));
    return (index.articles || []).map((article) => article.title).filter(Boolean);
  } catch { return []; }
}

function renderDraftMarkdown({ blog, type, brief, draft, dateKey }) {
  const lines = [
    `# ${draft.title}`,
    '',
    '<!-- 下書き: SNS-AI article-drafts が生成。未公開。品質ゲート（docs/article-quality-gate.md）通過後に既存経路で公開される。 -->',
    '',
    `- ブログ: ${blog.name}（${blog.platform}）／記事タイプ: ${type === 'revenue' ? '収益記事' : '集客記事'}`,
    `- タイトル代替案: ${(draft.title_alternatives || []).join(' ／ ') || '（なし）'}`,
    `- 検索説明: ${draft.search_description}`,
    `- ラベル候補: ${(draft.labels || []).join('、')}`,
    `- カスタムパーマリンク案: ${draft.permalink}`,
    `- 画像 alt 案: ${draft.image_alt}`,
    '',
    '## 本文',
    '',
    draft.body_markdown,
    '',
    '## 内部リンク候補',
    '',
    ...((draft.internal_links || []).map((link) => `- ${link.title} — ${link.reason}`)),
    '',
    '## リサーチブリーフ（生成側メモ）',
    '',
    `- テーマ: ${brief.topic}`,
    `- 角度: ${brief.angle}`,
    '- 確認した事実:',
    ...brief.facts.map((fact) => `  - ${fact.claim} [${fact.source_id}]`),
    '- 出典:',
    ...brief.sources.map((source) => `  - [${source.id}] ${source.title} — ${source.url}（確認日: ${source.checked_at || dateKey}）`),
    ''
  ];
  return lines.join('\n');
}

async function nextEntryDir(blogDir, dateKey, slug) {
  for (let n = 1; ; n += 1) {
    const name = `${dateKey}-${slug}${n === 1 ? '' : `-${n}`}`;
    const dir = join(blogDir, name);
    if (!existsSync(dir)) return { dir, name };
  }
}

// Rebuild article-queue/published-index.json from the queue itself, so the weekly metrics can
// join published URLs to article metadata. Only published entries are indexed; no personal or
// ASP measurement data is ever written here.
export async function refreshPublishedIndex(queueDir = QUEUE_DIR, now = new Date()) {
  const articles = [];
  if (existsSync(queueDir)) {
    for (const blogEntry of await readdir(queueDir, { withFileTypes: true })) {
      if (!blogEntry.isDirectory()) continue;
      const blogDir = join(queueDir, blogEntry.name);
      for (const entry of await readdir(blogDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        try {
          const meta = JSON.parse(await readFile(join(blogDir, entry.name, 'meta.json'), 'utf8'));
          if (meta.status === 'published' && meta.published_url) {
            articles.push({
              id: meta.id, blog: meta.blog, platform: meta.platform, article_type: meta.article_type,
              title: meta.topic?.title || '', published_url: meta.published_url, published_at: meta.published_at
            });
          }
        } catch { /* skip unreadable entries */ }
      }
    }
  }
  articles.sort((a, b) => String(a.published_at || '').localeCompare(String(b.published_at || '')));
  const index = { updated_at: jstIso(now), articles };
  await writeFile(join(queueDir, 'published-index.json'), `${JSON.stringify(index, null, 2)}\n`, 'utf8');
  return index;
}

export async function runArticleDrafts({ blog: blogId, type = 'traffic', topic = '', count = 1, dryRun = false, now = new Date(), config: configOverride } = {}) {
  const config = configOverride || await loadArticleConfig();
  const blog = config.blogs[blogId];
  if (!blog) throw new Error(`Unknown blog id "${blogId}" in config/blogs.json.`);
  if (!['traffic', 'revenue'].includes(type)) throw new Error(`article type must be traffic or revenue (got "${type}").`);
  const total = Math.min(Math.max(Number(count) || 1, 1), 3);
  const account = budgetAccount(config, blog);
  const dateKey = localDateKey(now, 'Asia/Tokyo');

  const state = (await loadBudgetSnapshot()).state;
  const route = chooseModel(config, { hard: type === 'revenue', budgetState: state });
  preflightPaidGeneration({ state, route, webSearch: true });

  const [draftPrompt, selfCheckPrompt, returnedReasons, existingTitles] = await Promise.all([
    readPrompt('draft.md'), readPrompt('self-check.md'), collectReturnedReasons(blogId), publishedTitles()
  ]);
  if (dryRun) {
    return { dryRun: true, blog: blogId, type, count: total, model: route.model, topic: topic || '(from research + cluster plan)' };
  }

  const seeds = topic
    ? [{ title: topic, angle: '' }]
    : await discoverTopics({ config, account, blog, count: total });

  const queued = [];
  for (let i = 0; i < total; i += 1) {
    const seed = seeds[Math.min(i, seeds.length - 1)];
    if (!seed) throw new Error('No topic seed available (research returned nothing and the blog has no cluster pillar).');
    const brief = await buildResearchBrief({ config, account, blog, type, seed, dateKey });
    const angle = brief.angles[i] || brief.angle || seed.angle || '';

    const draftCall = await responsesCall({
      config, account, model: route.model,
      system: draftPrompt,
      user: JSON.stringify({
        blog: { name: blog.name, platform: blog.platform, labels: blog.labels || [], cluster: blog.cluster || null },
        articleType: type === 'revenue' ? '収益記事' : '集客記事',
        researchBrief: { topic: brief.topic, angle, facts: brief.facts, sources: brief.sources },
        returnedReasons
      }, null, 2),
      maxOutputTokens: config.generation.maxOutputTokens?.draft || 12000,
      operation: 'article-draft', schema: DRAFT_SCHEMA, schemaName: 'article_draft'
    });
    const draft = draftCall.parsed;
    if (!draft?.title || !draft?.body_markdown) throw new Error('Draft generation returned no usable draft.');

    const selfCheckCall = await responsesCall({
      config, account, model: config.generation.models.standard,
      system: selfCheckPrompt,
      user: JSON.stringify({ draft, researchBrief: { facts: brief.facts, sources: brief.sources }, publishedTitles: existingTitles }, null, 2),
      maxOutputTokens: config.generation.maxOutputTokens?.selfCheck || 2000,
      operation: 'article-self-check', schema: SELF_CHECK_SCHEMA, schemaName: 'article_self_check'
    });
    const selfCheck = { checked_at: dateKey, ...(selfCheckCall.parsed || {}) };

    const slug = slugify(draft.permalink, 'article');
    const blogDir = join(QUEUE_DIR, blogId);
    await mkdir(blogDir, { recursive: true });
    const { dir, name } = await nextEntryDir(blogDir, dateKey, slug);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'draft.md'), renderDraftMarkdown({ blog, type, brief, draft, dateKey }), 'utf8');
    const meta = {
      id: `${blogId}-${dateKey.replaceAll('-', '')}-${slug}`,
      blog: blogId,
      platform: blog.platform,
      article_type: type,
      status: 'draft',
      created_at: jstIso(now),
      topic: {
        title: brief.topic,
        cluster: blog.cluster?.pillar || '',
        cluster_role: blog.cluster?.pillar && brief.topic === blog.cluster.pillar ? 'pillar' : 'branch'
      },
      current_draft: 'draft.md',
      sources: brief.sources.map((source) => ({ title: source.title, url: source.url, checked_at: source.checked_at })),
      self_check: selfCheck,
      gate: null,
      published_url: null,
      published_at: null,
      model: draftCall.model
    };
    await writeFile(join(dir, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
    queued.push({ dir: name, id: meta.id, title: draft.title });
  }

  await refreshPublishedIndex(QUEUE_DIR, now);
  return { queued, model: route.model };
}

function parseArgs(argv) {
  const args = { type: 'traffic', count: 1, topic: '', dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (key === '--blog') args.blog = argv[++i];
    else if (key === '--type') args.type = argv[++i];
    else if (key === '--topic') args.topic = argv[++i];
    else if (key === '--count') args.count = Number(argv[++i] || 1);
    else if (key === '--dry-run') args.dryRun = true;
  }
  args.blog = args.blog || process.env.INPUT_BLOG || '';
  args.type = process.env.INPUT_ARTICLE_TYPE && !argv.includes('--type') ? process.env.INPUT_ARTICLE_TYPE : args.type;
  args.topic = args.topic || process.env.INPUT_TOPIC || '';
  if (!argv.includes('--count') && process.env.INPUT_COUNT) args.count = Number(process.env.INPUT_COUNT || 1);
  return args;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    const args = parseArgs(process.argv.slice(2));
    if (!args.blog) throw new Error('Provide --blog <blog-id> (or INPUT_BLOG).');
    const out = await runArticleDrafts(args);
    if (out.dryRun) {
      console.log(JSON.stringify(out, null, 2));
    } else {
      for (const entry of out.queued) console.log(`Queued ${entry.id}: ${entry.title} (article-queue/${args.blog}/${entry.dir}/)`);
      if (process.env.GITHUB_STEP_SUMMARY) {
        const { appendFile } = await import('node:fs/promises');
        const rows = out.queued.map((entry) => `- \`${entry.id}\` — ${entry.title}`).join('\n');
        await appendFile(process.env.GITHUB_STEP_SUMMARY, `### Article drafts queued (not published)\n- blog: ${args.blog}\n- model: ${out.model}\n${rows}\n`);
      }
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildRequest, parseJsonResponse, suggestTerms, pickCategory, categorize, pickSchema, TERMS_SCHEMA } = require('../src/ai');
const { TOTES, BAGS, product, fakeShopify, fakeAnthropic, responder, message } = require('./helpers');

test('requests use structured output, low effort and the refusal fallback', () => {
  const req = buildRequest({ system: 's', text: 't', schema: TERMS_SCHEMA });
  assert.equal(req.model, 'claude-opus-5-5');
  assert.deepEqual(req.output_config, { effort: 'low', format: { type: 'json_schema', schema: TERMS_SCHEMA } });
  assert.deepEqual(req.betas, ['server-side-fallback-2026-07-01']);
  assert.equal(req.fallbacks, 'default');
});

test('no fallback for models that do not support it, or when disabled', () => {
  const parts = { system: 's', text: 't', schema: TERMS_SCHEMA };
  assert.equal(buildRequest(parts, { model: 'claude-haiku-5-5' }).fallbacks, undefined);
  assert.equal(buildRequest(parts, { fallback: false }).betas, undefined);
});

test('the answer is restricted to the candidates Shopify returned, or none', () => {
  assert.deepEqual(pickSchema([TOTES, BAGS]).properties.category_id.enum, [TOTES.id, BAGS.id, 'none']);
});

test('refusals, truncation and bad JSON become readable errors', () => {
  assert.throws(() => parseJsonResponse(message('', { stop_reason: 'refusal', stop_details: { category: 'bio' } })), /declined.*bio/);
  assert.throws(() => parseJsonResponse(message('{"te', { stop_reason: 'max_tokens' })), /cut off/);
  assert.throws(() => parseJsonResponse(message('nope')), /not valid JSON/);
});

test('search terms are trimmed, de-duplicated and capped', async () => {
  const client = fakeAnthropic(() => message({ terms: [' a ', 'a', '', 'b', 'c', 'd', 'e'] }));
  assert.deepEqual(await suggestTerms(client, product()), ['a', 'b', 'c', 'd']);
});

test('a category outside the candidate list is rejected', async () => {
  const client = fakeAnthropic(() => message({ category_id: 'gid://shopify/TaxonomyCategory/zz-1', confidence: 'high', reason: 'x' }));
  await assert.rejects(pickCategory(client, product(), [TOTES]), /not in the candidate list/);
});

test('"none" yields no category', async () => {
  const client = fakeAnthropic(() => message({ category_id: 'none', confidence: 'high', reason: 'Gift card.' }));
  assert.deepEqual(await pickCategory(client, product(), [TOTES]), { category: null, confidence: 'low', reason: 'Gift card.' });
});

test('categorize searches the suggested terms and the product type, skipping archived categories', async () => {
  const anthropic = fakeAnthropic();
  const result = await categorize({ anthropic, shopify: fakeShopify([]), product: product() });
  assert.equal(result.category.id, TOTES.id);
  assert.deepEqual(result.terms, ['tote bags', 'Bags']);
  assert.deepEqual(anthropic.requests[1].output_config.format.schema.properties.category_id.enum, [TOTES.id, BAGS.id, 'none']);
});

test('categorize fails clearly when the taxonomy returns nothing', async () => {
  const anthropic = fakeAnthropic(responder({ terms: ['zzz'] }));
  await assert.rejects(
    categorize({ anthropic, shopify: fakeShopify([]), product: product(1, { productType: '' }) }),
    /returned nothing for: zzz/,
  );
});

test('the real Anthropic SDK sends the request body unchanged to /v1/messages', async () => {
  const Anthropic = require('@anthropic-ai/sdk');
  const Client = Anthropic.default || Anthropic;
  const captured = [];
  const client = new Client({
    apiKey: 'test-key',
    maxRetries: 0,
    fetch: async (url, init) => {
      captured.push({ url: String(url), headers: new Headers(init.headers), body: JSON.parse(init.body) });
      return new Response(JSON.stringify(message({ category_id: TOTES.id, confidence: 'high', reason: 'ok' })), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });

  const result = await pickCategory(client, product(), [TOTES]);
  assert.equal(result.category.id, TOTES.id);
  const [{ url, headers, body }] = captured;
  assert.match(url, /\/v1\/messages(\?|$)/);
  assert.match(headers.get('anthropic-beta') || '', /server-side-fallback-2026-07-01/);
  assert.equal(body.fallbacks, 'default');
  assert.deepEqual(body.output_config.format.schema, pickSchema([TOTES]));
  assert.match(body.messages[0].content, /Candidate categories:\n/);
});

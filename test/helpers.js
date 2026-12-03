'use strict';

// Test doubles: a fake Shopify Admin client with products and a tiny taxonomy in memory, and
// a fake Anthropic client that returns canned structured output.

const gid = (code) => `gid://shopify/TaxonomyCategory/${code}`;

// Illustrative ids and names for the tests only.
const TOTES = { id: gid('lb-13'), fullName: 'Luggage & Bags > Tote Bags', isLeaf: true, isArchived: false };
const BAGS = { id: gid('lb'), fullName: 'Luggage & Bags', isLeaf: false, isArchived: false };
const OLD = { id: gid('lb-99'), fullName: 'Luggage & Bags > Retired', isLeaf: true, isArchived: true };

function product(n = 1, overrides = {}) {
  return {
    id: `gid://shopify/Product/${n}`,
    title: 'Canvas Tote Bag',
    handle: `canvas-tote-${n}`,
    vendor: 'Acme',
    productType: 'Bags',
    tags: ['canvas'],
    description: 'A heavy cotton canvas tote with a zip pocket.',
    category: null,
    ...overrides,
  };
}

function fakeShopify(products, { searches = { 'tote bags': [TOTES, OLD], bags: [BAGS, TOTES] } } = {}) {
  const calls = [];
  const known = [TOTES, BAGS, OLD];
  return {
    calls,
    products,
    async query(query, variables) {
      calls.push({ query, variables });
      if (query.includes('CategorizerProducts')) {
        const start = variables.after ? Number(variables.after) : 0;
        const page = products.slice(start, start + variables.first);
        const end = start + page.length;
        return { products: { nodes: page, pageInfo: { hasNextPage: end < products.length, endCursor: String(end) } } };
      }
      if (query.includes('TaxonomySearch')) {
        return { taxonomy: { categories: { nodes: searches[variables.search.toLowerCase()] || [] } } };
      }
      if (query.includes('CategoryNodes')) {
        return { nodes: variables.ids.map((id) => known.find((c) => c.id === id) || null) };
      }
      if (query.includes('CurrentCategory')) {
        return { nodes: variables.ids.map((id) => products.find((p) => p.id === id) || null) };
      }
      if (query.includes('SetProductCategory')) {
        const { id, category } = variables.product;
        const target = products.find((p) => p.id === id);
        if (target.title === 'REJECT') return { productUpdate: { product: null, userErrors: [{ field: ['category'], message: 'Category is invalid' }] } };
        target.category = known.find((c) => c.id === category);
        return { productUpdate: { product: target, userErrors: [] } };
      }
      throw new Error(`Unexpected query: ${query.slice(0, 40)}`);
    },
  };
}

function message(json, extra = {}) {
  return {
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model: 'claude-opus-5-5',
    stop_reason: 'end_turn',
    content: [{ type: 'text', text: typeof json === 'string' ? json : JSON.stringify(json) }],
    usage: { input_tokens: 10, output_tokens: 10 },
    ...extra,
  };
}

// Answers the search-term request and the category request differently.
function responder({ terms = ['tote bags'], pick = TOTES.id, confidence = 'high', reason = 'The title says tote bag.' } = {}) {
  return (request) => (request.output_config.format.schema.properties.terms
    ? message({ terms })
    : message({ category_id: pick, confidence, reason }));
}

function fakeAnthropic(respond = responder()) {
  const requests = [];
  const create = async (request) => {
    requests.push(request);
    return respond(request, requests.length);
  };
  return { requests, messages: { create }, beta: { messages: { create } } };
}

function io() {
  const out = [];
  const files = new Map();
  return {
    files,
    text: () => out.join(''),
    deps: {
      env: {},
      out: (t) => out.push(t),
      err: () => {},
      readFile: (p) => {
        if (!files.has(p)) throw new Error(`no file ${p}`);
        return files.get(p);
      },
      writeFile: (p, t) => files.set(p, t),
    },
  };
}

module.exports = { gid, TOTES, BAGS, OLD, product, fakeShopify, fakeAnthropic, responder, message, io };

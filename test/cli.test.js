'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { run } = require('../src/cli');
const { parseCsv, toCsv } = require('../src/csv');
const { COLUMNS, draftsToCsv } = require('../src/drafts');
const { normalizeCategoryId, isCategoryId, verifyCategories, findCandidates } = require('../src/taxonomy');
const { gid, TOTES, BAGS, OLD, product, fakeShopify, fakeAnthropic, message, responder, io } = require('./helpers');

const row = (over = {}) => {
  const values = {
    product_id: 'gid://shopify/Product/1', handle: 'canvas-tote-1', title: 'Canvas Tote Bag',
    current_category_id: '', current_category: '', proposed_category_id: TOTES.id,
    proposed_category: TOTES.fullName, confidence: 'high', notes: '', approve: 'yes', ...over,
  };
  return COLUMNS.map((c) => values[c]);
};
const csv = (...rows) => toCsv([COLUMNS, ...rows]);
const cell = (cols, name) => cols[COLUMNS.indexOf(name)];

test('audit lists only uncategorized products and exits 1', async () => {
  const t = io();
  const shopify = fakeShopify([product(1), product(2, { category: TOTES })]);
  assert.equal(await run(['audit'], { ...t.deps, shopify }), 1);
  assert.match(t.text(), /Scanned 2 product\(s\): 1 with no category/);
  assert.doesNotMatch(t.text(), /canvas-tote-2/);
});

test('a product set to the taxonomy\'s Uncategorized entry still counts', async () => {
  const t = io();
  const na = { id: gid('na'), fullName: 'Uncategorized' };
  assert.equal(await run(['audit'], { ...t.deps, shopify: fakeShopify([product(1, { category: na })]) }), 1);
});

test('audit exits 0 when everything is categorized, and --json is parseable', async () => {
  const t = io();
  assert.equal(await run(['audit', '--json'], { ...t.deps, shopify: fakeShopify([product(1, { category: TOTES })]) }), 0);
  assert.deepEqual(JSON.parse(t.text()), { scanned: 1, uncategorized: [] });
});

test('--limit counts uncategorized products across pages', async () => {
  const products = Array.from({ length: 60 }, (_, i) => product(i + 1, { category: i < 55 ? TOTES : null }));
  const t = io();
  await run(['audit', '--limit', '2'], { ...t.deps, shopify: fakeShopify(products) });
  assert.match(t.text(), /Scanned 57 product\(s\): 2 with no category/);
});

test('draft writes an unapproved row per product, caches searches and changes nothing', async () => {
  const t = io();
  const shopify = fakeShopify([product(1), product(2)]);
  assert.equal(await run(['draft', '--out', 'd.csv'], { ...t.deps, shopify, anthropic: fakeAnthropic() }), 0);
  const [header, first, second] = parseCsv(t.files.get('d.csv'));
  assert.deepEqual(header, COLUMNS);
  assert.equal(cell(first, 'proposed_category_id'), TOTES.id);
  assert.equal(cell(second, 'approve'), '');
  assert.ok(!shopify.calls.some((c) => c.query.includes('SetProductCategory')));
  assert.equal(shopify.calls.filter((c) => c.query.includes('TaxonomySearch')).length, 2);
});

test('draft records a failed product and carries on', async () => {
  const t = io();
  const ok = responder();
  const anthropic = fakeAnthropic((request, n) => (n === 1 ? message('', { stop_reason: 'refusal' }) : ok(request)));
  assert.equal(await run(['draft', '--out', 'd.csv'], { ...t.deps, shopify: fakeShopify([product(1), product(2)]), anthropic }), 1);
  const [, first, second] = parseCsv(t.files.get('d.csv'));
  assert.match(cell(first, 'notes'), /not drafted: Claude declined/);
  assert.equal(cell(second, 'proposed_category_id'), TOTES.id);
});

test('draft --all marks a category that is already right', async () => {
  const t = io();
  await run(['draft', '--out', 'd.csv', '--all'], { ...t.deps, shopify: fakeShopify([product(1, { category: TOTES })]), anthropic: fakeAnthropic() });
  assert.match(cell(parseCsv(t.files.get('d.csv'))[1], 'notes'), /^already set:/);
});

test('cells that a spreadsheet would run as a formula are neutralised', () => {
  const text = draftsToCsv([{ product: product(1, { title: '=HYPERLINK("x")' }), error: 'boom' }]);
  assert.equal(cell(parseCsv(text)[1], 'title'), '\'=HYPERLINK("x")');
});

test('apply is a dry run by default', async () => {
  const t = io();
  t.files.set('d.csv', csv(row()));
  const shopify = fakeShopify([product(1)]);
  assert.equal(await run(['apply', 'd.csv'], { ...t.deps, shopify }), 0);
  assert.match(t.text(), /Dry run: 1 to update/);
  assert.equal(shopify.products[0].category, null);
});

test('apply --write updates only approved rows and accepts short ids', async () => {
  const t = io();
  t.files.set('d.csv', csv(row({ proposed_category_id: 'lb-13' }), row({ product_id: 'gid://shopify/Product/2', approve: '' })));
  const shopify = fakeShopify([product(1), product(2)]);
  assert.equal(await run(['apply', 'd.csv', '--write'], { ...t.deps, shopify }), 0);
  assert.equal(shopify.products[0].category.id, TOTES.id);
  assert.equal(shopify.products[1].category, null);
});

test('apply keeps a category set after the draft, unless --force', async () => {
  const t = io();
  t.files.set('d.csv', csv(row()));
  const shopify = fakeShopify([product(1, { category: BAGS })]);
  await run(['apply', 'd.csv', '--write'], { ...t.deps, shopify });
  assert.match(t.text(), /changed in the store/);
  assert.equal(shopify.products[0].category.id, BAGS.id);
  await run(['apply', 'd.csv', '--write', '--force'], { ...t.deps, shopify });
  assert.equal(shopify.products[0].category.id, TOTES.id);
});

test('apply rejects empty, malformed, archived, missing and duplicate rows', async () => {
  const t = io();
  t.files.set('d.csv', csv(
    row({ proposed_category_id: '' }),
    row({ proposed_category_id: 'Tote Bags' }),
    row({ proposed_category_id: OLD.id }),
    row({ product_id: 'gid://shopify/Product/404' }),
    row(),
    row(),
  ));
  assert.equal(await run(['apply', 'd.csv'], { ...t.deps, shopify: fakeShopify([product(1)]) }), 1);
  assert.match(t.text(), /Dry run: 1 to update, 0 skipped, 5 invalid/);
});

test('apply reports a rejected mutation and exits 1', async () => {
  const t = io();
  t.files.set('d.csv', csv(row()));
  assert.equal(await run(['apply', 'd.csv', '--write'], { ...t.deps, shopify: fakeShopify([product(1, { title: 'REJECT' })]) }), 1);
  assert.match(t.text(), /failed .*Category is invalid/);
});

test('apply refuses a CSV without the required columns', async () => {
  const t = io();
  t.files.set('d.csv', 'product_id,approve\n1,yes\n');
  await assert.rejects(run(['apply', 'd.csv'], t.deps), /Missing column\(s\): current_category_id, proposed_category_id/);
});

test('search prints ids and names', async () => {
  const t = io();
  assert.equal(await run(['search', 'tote', 'bags'], { ...t.deps, shopify: fakeShopify([]) }), 0);
  assert.equal(t.text(), `${TOTES.id}  ${TOTES.fullName}\n`);
});

test('unknown options and commands are errors', async () => {
  await assert.rejects(run(['apply', 'd.csv', '--wrte'], io().deps), /Unknown option --wrte/);
  await assert.rejects(run(['toString'], io().deps), /Unknown command/);
});

test('category ids are normalised and checked', () => {
  assert.equal(normalizeCategoryId(' lb-13 '), TOTES.id);
  assert.equal(isCategoryId(gid('aa-1-13-8')), true);
  assert.equal(isCategoryId('gid://shopify/Product/1'), false);
});

test('verifyCategories drops ids Shopify rejects but surfaces other failures', async () => {
  const rejects = (msg) => ({ query: async () => { throw new Error(msg); } });
  assert.equal((await verifyCategories(rejects('GraphQL error: Invalid global id'), [TOTES.id])).size, 0);
  await assert.rejects(verifyCategories(rejects('Shopify returned HTTP 401'), [TOTES.id]), /401/);
});

test('candidates from several terms are interleaved and capped', async () => {
  const make = (code) => ({ id: gid(code), fullName: code, isArchived: false });
  const shopify = fakeShopify([], { searches: { a: [make('aa-1'), make('aa-2'), make('aa-3')], b: [make('bi-1')] } });
  const found = await findCandidates(shopify, ['a', 'b'], { max: 3 });
  assert.deepEqual(found.map((c) => c.fullName), ['aa-1', 'bi-1', 'aa-2']);
});

'use strict';

const { parseCsv, toCsv } = require('./csv');
const { normalizeCategoryId, isCategoryId } = require('./taxonomy');

const COLUMNS = [
  'product_id',
  'handle',
  'title',
  'current_category_id',
  'current_category',
  'proposed_category_id',
  'proposed_category',
  'confidence',
  'notes',
  'approve',
];

const REQUIRED = ['product_id', 'current_category_id', 'proposed_category_id', 'approve'];
const APPROVED = new Set(['y', 'yes', 'x', 'true', '1', 'approve', 'approved']);

// Spreadsheets run a cell that starts with = + - @ as a formula. Product titles and model
// text are untrusted, so those cells get a leading apostrophe.
const inert = (value) => {
  const text = String(value || '');
  return /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
};

function noteFor({ product, proposal, error }) {
  if (error) return `not drafted: ${error}`;
  if (!proposal.category) return `no candidate fits: ${proposal.reason}`;
  if (product.category && product.category.id === proposal.category.id) return `already set: ${proposal.reason}`;
  return proposal.reason;
}

function draftsToCsv(rows) {
  return toCsv([
    COLUMNS,
    ...rows.map((row) => {
      const { product, proposal } = row;
      const category = proposal && proposal.category;
      return [
        product.id,
        inert(product.handle),
        inert(product.title),
        product.category ? product.category.id : '',
        product.category ? product.category.fullName : '',
        category ? category.id : '',
        category ? category.fullName : '',
        category ? proposal.confidence : '',
        inert(noteFor(row)),
        '',
      ];
    }),
  ]);
}

// Reads a reviewed drafts CSV. Returns { rows, error }, where each row keeps its file line number.
function parseDraftsCsv(text) {
  const table = parseCsv(text);
  if (!table.length) return { rows: [], error: 'The file is empty.' };
  const header = table[0].map((h) => h.trim().toLowerCase());
  const missing = REQUIRED.filter((c) => !header.includes(c));
  if (missing.length) return { rows: [], error: `Missing column(s): ${missing.join(', ')}.` };
  const rows = table.slice(1).map((cols, index) => {
    const row = { line: index + 2 };
    header.forEach((name, i) => {
      row[name] = (cols[i] || '').trim();
    });
    return row;
  });
  return { rows, error: null };
}

const isApproved = (row) => APPROVED.has(String(row.approve || '').trim().toLowerCase());

// Pure: decides what `apply` would do for each approved row. `current` maps product id -> live
// category id, `valid` maps category id -> full name for ids Shopify confirmed.
function planApply(rows, current, valid, { force = false } = {}) {
  const plan = { update: [], skip: [], invalid: [] };
  const seen = new Set();
  for (const row of rows.filter(isApproved)) {
    const base = { line: row.line, label: row.handle || row.product_id || '(no id)' };
    const invalid = (reason) => plan.invalid.push({ ...base, reason });
    const skip = (reason) => plan.skip.push({ ...base, reason });
    const categoryId = normalizeCategoryId(row.proposed_category_id);

    if (!row.product_id) invalid('product_id is empty.');
    else if (!categoryId) invalid('Approved, but proposed_category_id is empty. Add an id (aipc search) or leave the row unapproved.');
    else if (!isCategoryId(categoryId)) invalid(`"${row.proposed_category_id}" is not a taxonomy category id.`);
    else if (!valid.has(categoryId)) invalid(`Shopify has no active category ${categoryId}.`);
    else if (!current.has(row.product_id)) invalid('Product not found in the store (deleted, or the id is wrong).');
    else if (seen.has(row.product_id)) invalid('This product is approved on more than one row.');
    else {
      seen.add(row.product_id);
      const live = current.get(row.product_id);
      if (live === categoryId) skip('Already set in the store.');
      // Stale check: someone chose a category after the draft was made. Keep theirs.
      else if (!force && live !== row.current_category_id) skip('Category changed in the store since this draft was made. Re-draft, or pass --force.');
      else plan.update.push({ ...base, productId: row.product_id, categoryId, name: valid.get(categoryId) });
    }
  }
  return plan;
}

module.exports = { COLUMNS, draftsToCsv, parseDraftsCsv, planApply, isApproved };

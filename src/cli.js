'use strict';

const fs = require('fs');
const { ShopifyGraphQLClient } = require('./graphql-client');
const { fetchProducts, fetchCurrentCategories, setCategory } = require('./products');
const { searchCategories, verifyCategories, normalizeCategoryId, isUncategorized } = require('./taxonomy');
const { categorize, DEFAULT_MODEL } = require('./ai');
const { draftsToCsv, parseDraftsCsv, planApply, isApproved } = require('./drafts');
const pkg = require('../package.json');

const HELP = `aipc - find Shopify products with no category and draft one for review

Usage:
  aipc audit  [--query <search>] [--limit <n>] [--json]
  aipc draft  --out <drafts.csv> [--query <search>] [--limit <n>] [--all]
              [--model <id>] [--no-fallback]
  aipc search <words>
  aipc apply  <drafts.csv> [--write] [--force]
  aipc --help | --version

Commands:
  audit   List products that have no product category. Read-only, no AI.
  draft   Have Claude choose a category from Shopify's taxonomy for each of those
          products and write the proposals to a CSV. Nothing in the store changes.
  search  Look up taxonomy category ids, to correct a row by hand.
  apply   Set the category on the rows you marked "yes" in the approve column.
          Dry run unless --write is given.

Options:
  --query <search>   Shopify product search, for example "status:active" or "vendor:Acme"
  --limit <n>        audit, draft: stop after n matching products
  --all              draft: also re-check products that already have a category
  --model <id>       draft: Claude model (default ${DEFAULT_MODEL})
  --no-fallback      draft: do not use the server-side refusal fallback
  --write            apply: actually update the store
  --force            apply: overwrite a category that changed since the draft was made

Environment:
  SHOPIFY_STORE_DOMAIN        my-store.myshopify.com
  SHOPIFY_ADMIN_ACCESS_TOKEN  Admin API token (read_products; write_products for apply --write)
  ANTHROPIC_API_KEY           Claude API key (draft only)
`;

const VALUED = new Set(['query', 'limit', 'out', 'model']);
const SWITCHES = new Set(['json', 'all', 'no-fallback', 'write', 'force', 'help', 'version']);

// Unknown options are an error, so a typo such as --wrte never silently changes what runs.
function parseArgs(argv) {
  const args = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      args._.push(arg);
      continue;
    }
    const name = arg.slice(2);
    if (VALUED.has(name)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new Error(`--${name} needs a value`);
      args.flags[name] = value;
      i += 1;
    } else if (SWITCHES.has(name)) {
      args.flags[name] = true;
    } else {
      throw new Error(`Unknown option --${name}. Run aipc --help.`);
    }
  }
  return args;
}

function parseLimit(value) {
  if (value === undefined) return Infinity;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new Error('--limit must be a positive whole number');
  return n;
}

function shopifyClientFromEnv(env) {
  if (!env.SHOPIFY_STORE_DOMAIN || !env.SHOPIFY_ADMIN_ACCESS_TOKEN) {
    throw new Error('Set SHOPIFY_STORE_DOMAIN and SHOPIFY_ADMIN_ACCESS_TOKEN first (see README).');
  }
  return new ShopifyGraphQLClient({ shop: env.SHOPIFY_STORE_DOMAIN, accessToken: env.SHOPIFY_ADMIN_ACCESS_TOKEN });
}

function anthropicClientFromEnv() {
  // Loaded only for `draft`, so the other commands work without any AI credentials.
  const Anthropic = require('@anthropic-ai/sdk');
  const AnthropicClient = Anthropic.default || Anthropic;
  return new AnthropicClient();
}

async function runAudit(args, deps) {
  const shopify = deps.shopify || shopifyClientFromEnv(deps.env);
  const { products, scanned } = await fetchProducts(shopify, {
    query: args.flags.query || null,
    limit: parseLimit(args.flags.limit),
    filter: isUncategorized,
  });
  if (args.flags.json) {
    deps.out(JSON.stringify({
      scanned,
      uncategorized: products.map((p) => ({ id: p.id, handle: p.handle, title: p.title, productType: p.productType })),
    }, null, 2) + '\n');
  } else {
    deps.out(`Scanned ${scanned} product(s): ${products.length} with no category.\n`);
    for (const p of products) deps.out(`  ${p.handle.padEnd(24)} ${p.title}\n`);
  }
  return products.length ? 1 : 0;
}

async function runDraft(args, deps) {
  const outPath = args.flags.out;
  if (!outPath) throw new Error('draft needs --out <file.csv>');
  const limit = parseLimit(args.flags.limit);
  const shopify = deps.shopify || shopifyClientFromEnv(deps.env);
  const anthropic = deps.anthropic || anthropicClientFromEnv();
  const { products } = await fetchProducts(shopify, {
    query: args.flags.query || null,
    limit,
    filter: args.flags.all ? () => true : isUncategorized,
  });
  if (!products.length) {
    deps.out('Nothing to draft: no matching product needs a category.\n');
    return 0;
  }

  const options = { model: args.flags.model || DEFAULT_MODEL, fallback: !args.flags['no-fallback'] };
  const cache = new Map();
  const rows = [];
  let failed = 0;
  for (const [index, product] of products.entries()) {
    deps.err(`Drafting ${index + 1}/${products.length}: ${product.handle}\n`);
    try {
      rows.push({ product, proposal: await categorize({ anthropic, shopify, product, cache, ...options }) });
    } catch (err) {
      failed += 1;
      rows.push({ product, error: err.message });
    }
    // Save after every product, so an interrupted run keeps the work already paid for.
    deps.writeFile(outPath, draftsToCsv(rows));
  }

  deps.out(`Wrote ${rows.length} draft(s) to ${outPath}${failed ? ` (${failed} could not be drafted, see the notes column)` : ''}.\n`);
  deps.out(`Check each proposed_category, put "yes" in the approve column for the ones you want, then run: aipc apply ${outPath}\n`);
  return failed ? 1 : 0;
}

async function runSearch(args, deps) {
  const term = args._.slice(1).join(' ').trim();
  if (!term) throw new Error('search needs words, for example: aipc search tote bags');
  const shopify = deps.shopify || shopifyClientFromEnv(deps.env);
  const found = await searchCategories(shopify, term, { first: 25 });
  if (!found.length) {
    deps.out(`No category matches "${term}".\n`);
    return 1;
  }
  for (const c of found) deps.out(`${c.id}  ${c.fullName}\n`);
  return 0;
}

async function runApply(args, deps) {
  const file = args._[1];
  if (!file) throw new Error('apply needs a drafts CSV file');
  const { rows, error } = parseDraftsCsv(deps.readFile(file));
  if (error) throw new Error(error);
  const approved = rows.filter(isApproved);
  if (!approved.length) {
    deps.out('No approved rows. Put "yes" in the approve column for the rows you want to apply.\n');
    return 0;
  }

  const shopify = deps.shopify || shopifyClientFromEnv(deps.env);
  const unique = (values) => [...new Set(values.filter(Boolean))];
  const current = await fetchCurrentCategories(shopify, unique(approved.map((r) => r.product_id)));
  const valid = await verifyCategories(shopify, unique(approved.map((r) => normalizeCategoryId(r.proposed_category_id))));
  const plan = planApply(rows, current, valid, { force: Boolean(args.flags.force) });

  for (const item of plan.invalid) deps.out(`  invalid  line ${item.line}  ${item.label}: ${item.reason}\n`);
  for (const item of plan.skip) deps.out(`  skip     line ${item.line}  ${item.label}: ${item.reason}\n`);

  if (!args.flags.write) {
    for (const item of plan.update) deps.out(`  update   line ${item.line}  ${item.label}: ${item.name}\n`);
    deps.out(`Dry run: ${plan.update.length} to update, ${plan.skip.length} skipped, ${plan.invalid.length} invalid. Add --write to apply.\n`);
    return plan.invalid.length ? 1 : 0;
  }

  let failed = 0;
  for (const item of plan.update) {
    try {
      await setCategory(shopify, item.productId, item.categoryId);
      deps.out(`  updated  line ${item.line}  ${item.label}: ${item.name}\n`);
    } catch (err) {
      failed += 1;
      deps.out(`  failed   line ${item.line}  ${item.label}: ${err.message}\n`);
    }
  }
  deps.out(`Updated ${plan.update.length - failed}, failed ${failed}, skipped ${plan.skip.length}, invalid ${plan.invalid.length}.\n`);
  return failed || plan.invalid.length ? 1 : 0;
}

const COMMANDS = new Map([['audit', runAudit], ['draft', runDraft], ['search', runSearch], ['apply', runApply]]);

async function run(argv, overrides = {}) {
  const deps = {
    env: process.env,
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
    readFile: (path) => fs.readFileSync(path, 'utf8'),
    writeFile: (path, text) => fs.writeFileSync(path, text),
    ...overrides,
  };
  const args = parseArgs(argv);
  const command = args._[0];
  if (args.flags.version) {
    deps.out(`${pkg.version}\n`);
    return 0;
  }
  if (!command || args.flags.help || command === 'help') {
    deps.out(HELP);
    return 0;
  }
  if (!COMMANDS.has(command)) throw new Error(`Unknown command "${command}". Run aipc --help.`);
  return COMMANDS.get(command)(args, deps);
}

module.exports = { run, parseArgs };

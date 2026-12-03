# shopify-ai-product-categorizer

Find the Shopify products that have no product category, have Claude choose one from Shopify's own taxonomy into a CSV you review, then set only the rows you approved.

We built this because older and imported catalogs keep turning up with the category field empty. Shopify uses the product category for category metafields, tax handling and sales channel listings, and it is one of the clearest signals about what a product is. Filling it in by hand across a few hundred products means searching a taxonomy with thousands of entries, over and over. Letting a model type the category from memory is worse: it produces names and ids that do not exist. Here Shopify supplies the candidate categories and Claude can only choose among them.

**Free audit for your own store while you're here:** [audit.ecomswiftllc.com](https://audit.ecomswiftllc.com/?utm_source=github&utm_medium=repo&utm_campaign=shopify-ai-product-categorizer) checks SEO, speed, CRO and AI visibility in one pass.

## Example

`aipc audit` is read-only and needs no AI key. For a two-product sample catalog:

```
$ aipc audit --query "status:active"
Scanned 2 product(s): 2 with no category.
  canvas-tote              Canvas Tote Bag
  market-tote              Market Tote
```

Draft categories into a CSV:

```
$ aipc draft --out drafts.csv --query "status:active"
Drafting 1/2: canvas-tote
Drafting 2/2: market-tote
Wrote 2 draft(s) to drafts.csv.
Check each proposed_category, put "yes" in the approve column for the ones you want, then run: aipc apply drafts.csv
```

Open it in any spreadsheet, mark the rows you agree with, and preview:

```
$ aipc apply drafts.csv
  update   line 2  canvas-tote: Luggage & Bags > Tote Bags
Dry run: 1 to update, 0 skipped, 0 invalid. Add --write to apply.
```

[`examples/drafts.sample.csv`](examples/drafts.sample.csv) shows the file layout, including a product where nothing fit and the row was left empty.

## How a category is chosen

1. Claude reads the title, vendor, product type, tags and description, and suggests up to four short search terms.
2. Each term (plus the product type, if set) is searched in Shopify's taxonomy through the Admin API. Archived categories are dropped, and the results are merged into at most 40 candidates.
3. Claude picks one candidate, or answers `none`. The response schema only allows the ids Shopify returned, and the code checks the answer against that list again.
4. The choice goes into the CSV with a confidence level and a one-sentence reason.

## Features

- **Audit first, no AI needed.** Lists products with no category, including ones set to the taxonomy's `Uncategorized` entry. Exit code `1` when any are found, so it works as a cron or CI check.
- **No invented categories.** Every proposal is an id Shopify returned for that product's search.
- **Told to stay broad when unsure.** A correct parent category is preferred over a narrower one that needs a guess about gender, age group, material or use.
- **A human approves every change.** `apply` touches only rows with `yes` in the `approve` column.
- **Correct any row by hand.** `aipc search "tote bags"` prints matching ids; paste one into `proposed_category_id`. Short codes such as `lb-13` work too, and `apply` confirms each id with Shopify before using it.
- **Dry run by default.** Nothing is written until you add `--write`.
- **Never overwrites a teammate's choice.** If a product's category changed after the draft was made, the row is skipped unless you pass `--force`.
- **Safe to open in a spreadsheet.** Cells that would be read as formulas are prefixed with an apostrophe.
- **Built for real catalogs.** Paginates the whole store, accepts Shopify product search syntax, retries HTTP 429, 5xx and `THROTTLED` responses, caches repeated taxonomy searches, and saves the CSV after every product so an interrupted run keeps its work. Tests run with `node --test`, including one that checks the request the Anthropic SDK actually sends.

## Installation

```bash
npm install -g github:EcomswiftLLC/shopify-ai-product-categorizer
aipc --help
```

Or from a clone:

```bash
git clone https://github.com/EcomswiftLLC/shopify-ai-product-categorizer.git
cd shopify-ai-product-categorizer
npm install
node bin/aipc.js --help
```

Requires Node.js 18+. The only dependency is the official Anthropic SDK (`@anthropic-ai/sdk`), used by `draft`.

### Credentials

You need an Admin API access token for your store, from a custom app with these scopes:

| Scope | Needed for |
| --- | --- |
| `read_products` | `audit`, `draft`, `search`, `apply` (dry run) |
| `write_products` | `apply --write` |

For `draft`, create an API key in the [Claude Console](https://platform.claude.com/).

```bash
export SHOPIFY_STORE_DOMAIN=my-store.myshopify.com
export SHOPIFY_ADMIN_ACCESS_TOKEN=shpat_xxxxxxxxxxxxxxxxxxxxxxxxxxxx
export ANTHROPIC_API_KEY=sk-ant-xxxxxxxx      # draft only
```

## Usage

```
aipc audit  [--query <search>] [--limit <n>] [--json]
aipc draft  --out <drafts.csv> [--query <search>] [--limit <n>] [--all]
            [--model <id>] [--no-fallback]
aipc search <words>
aipc apply  <drafts.csv> [--write] [--force]
```

| Option | Command | What it does |
| --- | --- | --- |
| `--query` | audit, draft | Shopify product search, for example `status:active` or `vendor:Acme` |
| `--limit` | audit, draft | Stop after this many matching products |
| `--json` | audit | Machine-readable report |
| `--all` | draft | Also re-check products that already have a category |
| `--model` | draft | Claude model id, default `claude-opus-5-5` |
| `--no-fallback` | draft | Turn off the server-side refusal fallback |
| `--write` | apply | Actually update the store |
| `--force` | apply | Overwrite a category that changed since the draft |

Start with `aipc draft --out drafts.csv --limit 20`, read the proposals carefully, then run the rest.

### Cost and privacy

`draft` makes two Claude requests per product. `audit`, `search` and `apply` make none. Check current prices on [Anthropic's pricing page](https://www.anthropic.com/pricing); `--model claude-sonnet-5-5` or `--model claude-haiku-5-5` costs less than the default.

`draft` sends each product's title, vendor, product type, up to 30 tags and the first 1,500 characters of its description to Anthropic. It sends no customer or order data. Do not run it on product data you are not allowed to share with a third-party API.

### As a library

```js
const Anthropic = require('@anthropic-ai/sdk');
const {
  ShopifyGraphQLClient,
  fetchProducts,
  isUncategorized,
  categorize,
} = require('shopify-ai-product-categorizer');

async function main() {
  const shopify = new ShopifyGraphQLClient({
    shop: process.env.SHOPIFY_STORE_DOMAIN,
    accessToken: process.env.SHOPIFY_ADMIN_ACCESS_TOKEN,
  });
  const anthropic = new (Anthropic.default || Anthropic)();
  const { products } = await fetchProducts(shopify, { filter: isUncategorized, limit: 5 });

  for (const product of products) {
    const result = await categorize({ anthropic, shopify, product });
    console.log(product.handle, '→', result.category ? result.category.fullName : 'none', result.confidence);
  }
}

main();
```

## What it does NOT do

- **Doesn't guarantee the category is right.** A thin or misleading product description produces a weak proposal. Confidence is the model's own estimate, not a measured accuracy figure.
- **Doesn't look at product images.** It works from text only.
- **Doesn't search the whole taxonomy at once.** If the search terms miss the right branch, the right category is never a candidate. Use `aipc search` and fix the row by hand.
- **Doesn't fill category metafields** such as colour or material. It sets the category only.
- **Doesn't change product type, tags or collections.** Automated collections or tax settings that depend on the category may react to the new value, so review before you write.
- **Doesn't give tax advice.** If the category affects how a product is taxed where you sell, confirm those rows with whoever handles your tax.
- **Is tested against a mock Shopify client, not against your catalog.** The GraphQL operations were validated against the 2026-04 Admin API schema.

## FAQ

**Doesn't Shopify already suggest categories?**
The Shopify admin can suggest a category while you edit products, and for a handful of products that is the quickest route. This tool is for working through a larger backlog from the command line, with a file you can share, review offline and apply in one pass.

**What happens when nothing fits?**
The row is written with an empty proposal and the reason in `notes`. Approving an empty row is reported as invalid, so it can never clear a category.

**Can I undo a change?**
Keep the CSV: `current_category_id` records what each product had before. Rows that had no category must be cleared in the Shopify admin.

**Does it work with non-English catalogs?**
Claude is asked for English search terms, because that is what the taxonomy search is queried with. Review non-English drafts more carefully.

If you would rather have someone check your product data for you, the [free store audit](https://audit.ecomswiftllc.com/?utm_source=github&utm_medium=repo&utm_campaign=shopify-ai-product-categorizer) covers SEO and AI visibility, and [our free Shopify tools](https://www.ecomswiftllc.com/free-tools) handle more of the checklist.

## Related Shopify tools

- [`shopify-product-csv-linter`](https://github.com/EcomswiftLLC/shopify-product-csv-linter) — checks a product import CSV before it reaches the store.
- [`shopify-product-feed-validator`](https://github.com/EcomswiftLLC/shopify-product-feed-validator) — validates product feeds for shopping channels.
- [`shopify-ai-shopping-readiness`](https://github.com/Ecom-Swift-LLC/shopify-ai-shopping-readiness) — audits how ready your product data is for AI shopping agents.
- [`shopify-ai-seo-meta-writer`](https://github.com/Ecom-Swift-LLC/shopify-ai-seo-meta-writer) — the same draft, review and apply workflow for SEO titles and meta descriptions.
- [`shopify-ai-alt-text-writer`](https://github.com/Ecom-Swift-LLC/shopify-ai-alt-text-writer) — the same workflow for product image alt text.
- [`shopify-metafields-manager`](https://github.com/Ecom-Swift-LLC/shopify-metafields-manager) — bulk export and import for metafields.

## Contributing

Issues and pull requests are welcome, especially examples of products that land in the wrong branch.

```bash
npm install
npm test
```

## Roadmap

- Use the first product image when the text is thin.
- Browse down the tree from a chosen parent when the search misses.
- Draft category metafield values after the category is set.

## License

MIT © Ecom Swift LLC

## Need help?

This project is maintained by **Ecom Swift LLC**, a Shopify Partner.

- 🛍️ Shopify Partner Directory: https://www.shopify.com/partners/directory/partner/waowy
- ✉️ Email: support@ecomswiftllc.com
- 💬 WhatsApp: https://wa.me/16312511767

---

Want your product data cleaned up by people who do this every week? [Get a free store audit](https://audit.ecomswiftllc.com/?utm_source=github&utm_medium=repo&utm_campaign=shopify-ai-product-categorizer) (SEO, speed, CRO, AI visibility) or browse our other [free Shopify tools](https://www.ecomswiftllc.com/free-tools). We're **Ecom Swift LLC**, a Shopify Partner Agency — [www.ecomswiftllc.com](https://www.ecomswiftllc.com).

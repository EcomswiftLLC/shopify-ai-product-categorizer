'use strict';

const DEFAULT_API_VERSION = '2026-04';
const MAX_BACKOFF_MS = 15000;

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const backoff = (attempt) => Math.min(1000 * 2 ** attempt, MAX_BACKOFF_MS);

// Minimal Admin GraphQL client. Retries HTTP 429 and 5xx responses, and THROTTLED
// cost errors, with exponential backoff. Other GraphQL errors are thrown immediately.
class ShopifyGraphQLClient {
  constructor({
    shop,
    accessToken,
    apiVersion = DEFAULT_API_VERSION,
    fetchImpl = globalThis.fetch,
    maxRetries = 5,
    sleep = defaultSleep,
  } = {}) {
    if (!shop) throw new Error('shop is required, for example my-store.myshopify.com');
    if (!accessToken) throw new Error('accessToken is required');
    const host = String(shop).replace(/^https?:\/\//, '').replace(/\/+$/, '');
    this.endpoint = `https://${host}/admin/api/${apiVersion}/graphql.json`;
    this.accessToken = accessToken;
    this.fetchImpl = fetchImpl;
    this.maxRetries = maxRetries;
    this.sleep = sleep;
  }

  async query(query, variables = {}) {
    for (let attempt = 0; ; attempt += 1) {
      const res = await this.fetchImpl(this.endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Shopify-Access-Token': this.accessToken,
        },
        body: JSON.stringify({ query, variables }),
      });

      if (res.status === 429 || res.status >= 500) {
        if (attempt >= this.maxRetries) {
          throw new Error(`Shopify returned HTTP ${res.status} after ${attempt + 1} attempts`);
        }
        const retryAfter = Number(res.headers.get('retry-after'));
        await this.sleep(retryAfter > 0 ? retryAfter * 1000 : backoff(attempt));
        continue;
      }

      const body = await res.json().catch(() => null);
      if (!res.ok || !body) {
        throw new Error(`Shopify returned HTTP ${res.status} without a GraphQL body`);
      }

      const errors = body.errors || [];
      if (errors.some((err) => err.extensions && err.extensions.code === 'THROTTLED')) {
        if (attempt >= this.maxRetries) throw new Error('Shopify kept throttling this request');
        await this.sleep(backoff(attempt));
        continue;
      }
      if (errors.length) {
        throw new Error(`GraphQL error: ${errors.map((err) => err.message).join('; ')}`);
      }
      return body.data;
    }
  }
}

module.exports = { ShopifyGraphQLClient, DEFAULT_API_VERSION, backoff };

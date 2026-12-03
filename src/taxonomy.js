'use strict';

const SEARCH_QUERY = `query TaxonomySearch($search: String!, $first: Int!) {
  taxonomy {
    categories(search: $search, first: $first) {
      nodes {
        id
        fullName
        isLeaf
        isArchived
      }
    }
  }
}`;

const NODE_QUERY = `query CategoryNodes($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on TaxonomyCategory {
      id
      fullName
      isArchived
    }
  }
}`;

const ID_PREFIX = 'gid://shopify/TaxonomyCategory/';
// The taxonomy's own "Uncategorized" entry. A product set to it still needs a real category.
const UNCATEGORIZED_ID = `${ID_PREFIX}na`;

const isUncategorized = (product) => !product.category || product.category.id === UNCATEGORIZED_ID;

// Accepts a full gid or the short code ("aa-1-13-8") a reviewer may type into the CSV.
function normalizeCategoryId(value) {
  const text = String(value || '').trim();
  if (!text || text.startsWith('gid://')) return text;
  return `${ID_PREFIX}${text}`;
}

const isCategoryId = (id) => id.startsWith(ID_PREFIX) && /^[a-z]{2}(-\d+)*$/.test(id.slice(ID_PREFIX.length));

async function searchCategories(client, term, { first = 15 } = {}) {
  const data = await client.query(SEARCH_QUERY, { search: term, first });
  return data.taxonomy.categories.nodes.filter((c) => !c.isArchived && c.id !== UNCATEGORIZED_ID);
}

// Runs every search term and merges the results without duplicates. `cache` (a Map) saves
// repeat searches across products of the same kind.
async function findCandidates(client, terms, { cache = new Map(), max = 40 } = {}) {
  const lists = [];
  for (const term of terms) {
    const key = term.toLowerCase();
    if (!cache.has(key)) cache.set(key, await searchCategories(client, term));
    lists.push(cache.get(key));
  }
  // Interleave, so one broad term cannot crowd the others out of the candidate list.
  const seen = new Map();
  const longest = Math.max(0, ...lists.map((l) => l.length));
  for (let i = 0; i < longest && seen.size < max; i += 1) {
    for (const list of lists) {
      if (list[i] && !seen.has(list[i].id) && seen.size < max) seen.set(list[i].id, list[i]);
    }
  }
  return [...seen.values()];
}

// Map of category id -> full name, for the ids that exist and are not archived.
async function verifyCategories(client, ids) {
  const found = new Map();
  for (const id of ids.filter(isCategoryId)) {
    let data;
    try {
      data = await client.query(NODE_QUERY, { ids: [id] });
    } catch (err) {
      // A GraphQL "invalid id" error means Shopify does not recognise it. Anything else is a real failure.
      if (err.message.startsWith('GraphQL error:') && /invalid|not found|does not exist/i.test(err.message)) continue;
      throw err;
    }
    const node = data.nodes[0];
    if (node && node.id && !node.isArchived) found.set(node.id, node.fullName);
  }
  return found;
}

module.exports = { ID_PREFIX, UNCATEGORIZED_ID, isUncategorized, normalizeCategoryId, isCategoryId, searchCategories, findCandidates, verifyCategories };

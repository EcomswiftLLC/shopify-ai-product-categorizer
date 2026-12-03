'use strict';

const PRODUCTS_QUERY = `query CategorizerProducts($first: Int!, $after: String, $query: String) {
  products(first: $first, after: $after, query: $query) {
    nodes {
      id
      title
      handle
      vendor
      productType
      tags
      description
      category {
        id
        fullName
      }
    }
    pageInfo {
      hasNextPage
      endCursor
    }
  }
}`;

const CURRENT_QUERY = `query CurrentCategory($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on Product {
      id
      category {
        id
        fullName
      }
    }
  }
}`;

const UPDATE_MUTATION = `mutation SetProductCategory($product: ProductUpdateInput!) {
  productUpdate(product: $product) {
    product {
      id
      category {
        id
        fullName
      }
    }
    userErrors {
      field
      message
    }
  }
}`;

const PAGE_SIZE = 50;

// Walks the catalog. `filter` picks the products to keep and `limit` counts kept products,
// so "--limit 20" means twenty uncategorized products, not the first twenty in the store.
async function fetchProducts(client, { query = null, limit = Infinity, filter = () => true } = {}) {
  const kept = [];
  let scanned = 0;
  let after = null;
  for (;;) {
    const data = await client.query(PRODUCTS_QUERY, { first: PAGE_SIZE, after, query });
    const { nodes, pageInfo } = data.products;
    for (const product of nodes) {
      scanned += 1;
      if (filter(product)) kept.push(product);
      if (kept.length >= limit) return { products: kept, scanned };
    }
    if (!pageInfo.hasNextPage) return { products: kept, scanned };
    after = pageInfo.endCursor;
  }
}

// Map of product id -> current category id ('' when the product has none).
async function fetchCurrentCategories(client, ids) {
  const current = new Map();
  for (let i = 0; i < ids.length; i += PAGE_SIZE) {
    const data = await client.query(CURRENT_QUERY, { ids: ids.slice(i, i + PAGE_SIZE) });
    for (const node of data.nodes) {
      if (node && node.id) current.set(node.id, node.category ? node.category.id : '');
    }
  }
  return current;
}

async function setCategory(client, productId, categoryId) {
  const data = await client.query(UPDATE_MUTATION, { product: { id: productId, category: categoryId } });
  const { userErrors } = data.productUpdate;
  if (userErrors.length) throw new Error(userErrors.map((e) => e.message).join('; '));
}

module.exports = { fetchProducts, fetchCurrentCategories, setCategory };

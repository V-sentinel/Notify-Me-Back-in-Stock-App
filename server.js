const express = require('express');
const cron = require('node-cron');

const app = express();
app.use(express.json());

const SHOPIFY_SHOP = process.env.SHOPIFY_SHOP;
const SHOPIFY_TOKEN = process.env.SHOPIFY_ACCESS_TOKEN;
const APP_SECRET = process.env.APP_SECRET;
const FLOW_TRIGGER_HANDLE = 'back_in_stock_notification';

// ─── Shopify GraphQL Helper ───────────────────────────────────────────────────
async function shopifyQuery(query, variables = {}) {
  const res = await fetch(`https://${SHOPIFY_SHOP}/admin/api/2024-01/graphql.json`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Shopify-Access-Token': SHOPIFY_TOKEN
    },
    body: JSON.stringify({ query, variables })
  });
  const json = await res.json();
  if (json.errors) console.error('GraphQL errors:', json.errors);
  return json;
}

// ─── Get All Waiting Customers (paginated) ────────────────────────────────────
async function getAllWaitingCustomers() {
  let customers = [];
  let cursor = null;
  let hasNextPage = true;

  while (hasNextPage) {
    const data = await shopifyQuery(`
      query getCustomers($cursor: String) {
        customers(first: 50, after: $cursor, query: "tag:back-in-stock-waiting") {
          pageInfo { hasNextPage endCursor }
          nodes {
            id email tags
            metafield(namespace: "custom", key: "customer_notify_variants") {
              id value
            }
          }
        }
      }
    `, { cursor });

    const page = data.data?.customers;
    if (!page) break;
    customers = customers.concat(page.nodes);
    hasNextPage = page.pageInfo.hasNextPage;
    cursor = page.pageInfo.endCursor;
  }

  return customers;
}

// ─── Check If Variant Is In Stock ─────────────────────────────────────────────
async function checkVariantStock(variantGid) {
  const data = await shopifyQuery(`
    query checkStock($id: ID!) {
      productVariant(id: $id) {
        availableForSale
        inventoryQuantity
      }
    }
  `, { id: variantGid });

  const variant = data.data?.productVariant;
  if (!variant) return false;
  return variant.availableForSale && variant.inventoryQuantity > 0;
}

// ─── Get Variant + Product Details ───────────────────────────────────────────
async function getVariantDetails(variantGid) {
  const data = await shopifyQuery(`
    query getDetails($id: ID!) {
      productVariant(id: $id) {
        title
        product {
          title
          handle
          featuredImage { url }
        }
      }
    }
  `, { id: variantGid });

  const variant = data.data?.productVariant;
  return {
    variantTitle: variant?.title,
    productTitle: variant?.product?.title,
    productUrl: `https://${SHOPIFY_SHOP}/products/${variant?.product?.handle}`,
    imageUrl: variant?.product?.featuredImage?.url
  };
}

// ─── Fire Shopify Flow Trigger ────────────────────────────────────────────────
async function fireFlowTrigger(payload) {
  const data = await shopifyQuery(`
    mutation flowTrigger($handle: String!, $payload: JSON!) {
      flowTriggerReceive(handle: $handle, payload: $payload) {
        userErrors { field message }
      }
    }
  `, {
    handle: FLOW_TRIGGER_HANDLE,
    payload: JSON.stringify(payload)
  });

  const errors = data.data?.flowTriggerReceive?.userErrors;
  if (errors?.length) console.error('Flow trigger errors:', errors);
  else console.log(`🚀 Flow triggered for ${payload.customer_email}`);
}

// ─── Update Customer Metafield ────────────────────────────────────────────────
async function updateCustomerMetafield(customerId, metafieldId, newList) {
  await shopifyQuery(`
    mutation updateMetafield($input: CustomerInput!) {
      customerUpdate(input: $input) {
        userErrors { field message }
      }
    }
  `, {
    input: {
      id: customerId,
      metafields: [{
        id: metafieldId,
        value: JSON.stringify(newList),
        type: 'list.variant_reference'
      }]
    }
  });
  console.log(`📝 Metafield updated for customer ${customerId}`);
}

// ─── Remove Tag From Customer ─────────────────────────────────────────────────
async function removeCustomerTag(customerId, currentTags) {
  const newTags = currentTags.filter(t => t !== 'back-in-stock-waiting');
  await shopifyQuery(`
    mutation removeTags($input: CustomerInput!) {
      customerUpdate(input: $input) {
        userErrors { field message }
      }
    }
  `, { input: { id: customerId, tags: newTags } });
  console.log(`🏷️ Tag removed from customer ${customerId}`);
}

// ─── Main Poll Function ───────────────────────────────────────────────────────
async function runPoll() {
  console.log('\n🔄 Starting back-in-stock poll...');

  const customers = await getAllWaitingCustomers();
  console.log(`👥 Found ${customers.length} waiting customers`);

  for (const customer of customers) {
    if (!customer.metafield?.value) continue;

    let variantList = JSON.parse(customer.metafield.value);
    let updatedList = [...variantList];
    let notified = 0;

    console.log(`\n👤 Checking ${customer.email} — ${variantList.length} variant(s)`);

    for (const variantGid of variantList) {
      const inStock = await checkVariantStock(variantGid);
      console.log(`  📦 ${variantGid} → ${inStock ? 'IN STOCK ✅' : 'still out ❌'}`);

      if (inStock) {
        const details = await getVariantDetails(variantGid);

        await fireFlowTrigger({
          customer_id: customer.id,
          customer_email: customer.email,
          product_title: details.productTitle,
          variant_title: details.variantTitle,
          product_url: details.productUrl,
          image_url: details.imageUrl,
          variant_id: variantGid
        });

        // Remove this variant from list immediately
        updatedList = updatedList.filter(v => v !== variantGid);
        notified++;
      }
    }

    // Only update if something changed
    if (notified > 0) {
      await updateCustomerMetafield(
        customer.id,
        customer.metafield.id,
        updatedList
      );

      // Remove tag if no more variants waiting
      if (updatedList.length === 0) {
        await removeCustomerTag(customer.id, customer.tags);
        console.log(`  ✅ ${customer.email} fully notified — cleaned up`);
      }
    }
  }

  console.log('\n✅ Poll complete\n');
}

// ─── Cron Schedule (every 2 hours) ───────────────────────────────────────────
cron.schedule('0 */2 * * *', runPoll);

// ─── Manual Trigger Endpoint (for testing) ────────────────────────────────────
app.get('/run-poll', async (req, res) => {
  if (req.headers['x-app-secret'] !== APP_SECRET) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  await runPoll();
  res.json({ status: 'Poll completed' });
});

// ─── Health Check ─────────────────────────────────────────────────────────────
app.get('/', (req, res) => res.json({ status: 'Back-in-stock monitor running ✅' }));

app.listen(3000, () => console.log('🚀 App running on port 3000'));

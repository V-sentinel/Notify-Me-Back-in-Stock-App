const express = require('express');
const cron = require('node-cron');
const nodemailer = require('nodemailer');

const app = express();
app.use(express.json());

const SHOPIFY_SHOP = process.env.SHOPIFY_SHOP;
const SHOPIFY_TOKEN = process.env.SHOPIFY_ACCESS_TOKEN;
const APP_SECRET = process.env.APP_SECRET;
const GMAIL_USER = process.env.GMAIL_USER;
const GMAIL_APP_PASSWORD = process.env.GMAIL_APP_PASSWORD;

// ─── Email Transporter ────────────────────────────────────────────────────────
const transporter = nodemailer.createTransport({
  service: 'gmail',
  auth: {
    user: GMAIL_USER,
    pass: GMAIL_APP_PASSWORD
  }
});

// ─── Send Back In Stock Email ─────────────────────────────────────────────────
async function sendRestockEmail({ email, productTitle, variantTitle, productUrl, imageUrl }) {
  const mailOptions = {
    from: `"The Baking Tools" <${GMAIL_USER}>`,
    to: email,
    subject: `🎉 ${productTitle} is back in stock!`,
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px;">
        
        <h1 style="color: #333; font-size: 24px;">Good news!</h1>
        
        <p style="color: #555; font-size: 16px;">
          An item you requested is back in stock and ready to order.
        </p>

        ${imageUrl ? `
          <img src="${imageUrl}" alt="${productTitle}" 
            style="width: 100%; max-width: 400px; border-radius: 8px; margin: 20px 0;" />
        ` : ''}

        <h2 style="color: #333;">${productTitle}</h2>
        ${variantTitle && variantTitle !== 'Default Title' 
          ? `<p style="color: #777; font-size: 14px;">Variant: ${variantTitle}</p>` 
          : ''}

        <p style="color: #e44; font-weight: bold; font-size: 14px;">
          ⚡ Hurry — stock is limited!
        </p>

        <a href="${productUrl}" 
          style="display: inline-block; background: #000; color: #fff; 
                 padding: 14px 32px; text-decoration: none; border-radius: 4px; 
                 font-weight: bold; font-size: 16px; margin: 20px 0;">
          Shop Now →
        </a>

        <hr style="border: none; border-top: 1px solid #eee; margin: 30px 0;" />
        
        <p style="color: #aaa; font-size: 12px;">
          You received this email because you signed up for a back-in-stock 
          notification on <a href="https://${SHOPIFY_SHOP}">thebakingtools.com</a>.
        </p>

      </div>
    `
  };

  await transporter.sendMail(mailOptions);
  console.log(`📧 Email sent to ${email}`);
}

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

// ─── Get All Waiting Customers ────────────────────────────────────────────────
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

// ─── Check Variant Stock ──────────────────────────────────────────────────────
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

// ─── Get Variant Details ──────────────────────────────────────────────────────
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
}

// ─── Remove Tag ───────────────────────────────────────────────────────────────
async function removeCustomerTag(customerId, currentTags) {
  const newTags = currentTags.filter(t => t !== 'back-in-stock-waiting');
  await shopifyQuery(`
    mutation removeTags($input: CustomerInput!) {
      customerUpdate(input: $input) {
        userErrors { field message }
      }
    }
  `, { input: { id: customerId, tags: newTags } });
}

// ─── Main Poll Function ───────────────────────────────────────────────────────
async function runPoll() {
  console.log('\n🔄 Starting back-in-stock poll...');

  const customers = await getAllWaitingCustomers();
  console.log(`👥 ${customers.length} waiting customers found`);

  for (const customer of customers) {
    if (!customer.metafield?.value) continue;

    let variantList = JSON.parse(customer.metafield.value);
    let updatedList = [...variantList];
    let notified = 0;

    console.log(`\n👤 ${customer.email} — watching ${variantList.length} variant(s)`);

    for (const variantGid of variantList) {
      const inStock = await checkVariantStock(variantGid);
      console.log(`  📦 ${variantGid} → ${inStock ? 'IN STOCK ✅' : 'still out ❌'}`);

      if (inStock) {
        const details = await getVariantDetails(variantGid);

        try {
          await sendRestockEmail({
            email: customer.email,
            productTitle: details.productTitle,
            variantTitle: details.variantTitle,
            productUrl: details.productUrl,
            imageUrl: details.imageUrl
          });

          // Remove variant from list after notifying
          updatedList = updatedList.filter(v => v !== variantGid);
          notified++;
        } catch (err) {
          console.error(`❌ Email failed for ${customer.email}:`, err.message);
        }
      }
    }

    if (notified > 0) {
      await updateCustomerMetafield(customer.id, customer.metafield.id, updatedList);

      if (updatedList.length === 0) {
        await removeCustomerTag(customer.id, customer.tags);
        console.log(`  🏷️ Tag removed — ${customer.email} fully notified`);
      }
    }
  }

  console.log('\n✅ Poll complete\n');
}

// ─── Cron: Every 2 Hours ──────────────────────────────────────────────────────
cron.schedule('0 */2 * * *', runPoll);

// ─── Manual Test Endpoint ─────────────────────────────────────────────────────
app.get('/run-poll', async (req, res) => {
  if (req.headers['x-app-secret'] !== APP_SECRET) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  await runPoll();
  res.json({ status: 'Poll completed ✅' });
});

// ─── Health Check ─────────────────────────────────────────────────────────────
app.get('/', (req, res) => res.json({ 
  status: '🚀 Back-in-stock monitor running',
  nextPoll: 'Every 2 hours'
}));

app.listen(3000, () => console.log('🚀 App running on port 3000'));

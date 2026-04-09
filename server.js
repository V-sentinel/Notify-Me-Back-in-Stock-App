// Install: npm install express @shopify/shopify-api dotenv cors
require('dotenv').config();
const express = require('express');
const cors = require('cors');
const app = express();

app.use(cors());
app.use(express.json());

// API Configuration
const SHOP = process.env.SHOPIFY_SHOP; // e.g., your-store.myshopify.com
const TOKEN = process.env.SHOPIFY_ACCESS_TOKEN;
const SECRET = process.env.APP_SECRET; // A password you create

app.post('/notify-me', async (req, res) => {
  // Security check: Match your custom password
  if (req.headers['x-app-secret'] !== SECRET) return res.status(401).send('Unauthorized');

  const { customerId, variantId } = req.body;
  const gidCustomer = `gid://shopify/Customer/${customerId}`;
  const gidVariant = `gid://shopify/ProductVariant/${variantId}`;

  try {
    // 1. Fetch current metafield list
    const getQuery = `query($id: ID!) { customer(id: $id) { metafield(namespace: "custom", key: "customer_notify_variants") { value } } }`;
    const getRes = await fetch(`https://${SHOP}/admin/api/2024-04/graphql.json`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': TOKEN },
      body: JSON.stringify({ query: getQuery, variables: { id: gidCustomer } })
    });
    const result = await getRes.json();
    
    let variants = result.data.customer.metafield ? JSON.parse(result.data.customer.metafield.value) : [];
    if (!variants.includes(gidVariant)) variants.push(gidVariant);

    // 2. Update Metafield & Add Tag
    const updateMutation = `mutation($input: CustomerInput!) { customerUpdate(input: $input) { customer { id } } }`;
    await fetch(`https://${SHOP}/admin/api/2024-04/graphql.json`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': TOKEN },
      body: JSON.stringify({
        query: updateMutation,
        variables: {
          input: {
            id: gidCustomer,
            tags: ["back-in-stock-waiting"],
            metafields: [{
              namespace: "custom",
              key: "customer_notify_variants",
              type: "list.variant_reference",
              value: JSON.stringify(variants)
            }]
          }
        }
      })
    });

    res.status(200).send({ success: true });
  } catch (err) {
    res.status(500).send(err.message);
  }
});

app.listen(process.env.PORT || 3000, () => console.log('App is live!'));

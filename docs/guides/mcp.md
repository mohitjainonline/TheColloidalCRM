# Connect Claude or ChatGPT to One (MCP)

One has an **MCP server**: Claude, ChatGPT and other AI apps that support MCP connectors can use One for you ("show Sharma's unpaid invoices", "add this lead", "make an order of 10 boxes for Gupta Stores"). You sign in to One and press **Allow**; there is nothing to copy except one address.

The address (also in One → **Settings → AI → Connected AI apps**):

```
https://one.thecolloidal.com/api/mcp
```

## Claude (claude.ai or the Claude desktop app)

1. Open **Settings → Connectors** → **Add custom connector**.
2. Name: `One`. URL: the address above. Press **Add**.
3. Press **Connect**. One's page opens: sign in, check what Claude may do, press **Allow**.
4. In a chat, turn on the One connector (tools menu) and ask.

## ChatGPT

1. Open **Settings → Connectors** (on some plans: **Settings → Apps & Connectors → Advanced → Developer mode** first).
2. **Create** a connector: name `One`, MCP server URL: the address above, authentication **OAuth**.
3. Sign in to One and press **Allow**.

## Other AI apps

Any MCP client with "Streamable HTTP" and OAuth works: it finds One's sign-in by itself (OAuth 2.1 with PKCE, dynamic client registration).

## What you choose on the Allow page

- **Read**: customers, products, prices, stock, orders, invoices, payments, leads, tickets
- **Create and change**: orders, payments, products, customers, leads, tickets
- **Messages**: WhatsApp templates and emails

It always acts **as you** in **this business**: only what your role allows and only the records you can see. With several businesses, the one open in One when you press Allow is the one it uses.

## Approvals stay in One

Money (orders, payments, invoices), messages to more than one person, exports and deletes are **never** done straight from the AI app. The AI app gets "waiting for approval" with a link; open **One → AI assistant → Waiting for you** and press **Yes, do it** (or **No**). The AI app can then check the result. Small actions follow your "Do without asking me" settings (Settings → AI). After the AI app has read customer or lead text, every change waits for your approval for 15 minutes.

The AI app can never change roles, billing, API keys, passwords or the team, delete the business or move data.

## Disconnect

**Settings → AI → Connected AI apps → Disconnect** ends it at once. An owner sees and can disconnect everyone's AI apps. Turning off "Connected AI apps may be used" stops all of them. If you leave the business, or lose the "Use the AI assistant" permission, it stops working too.

## Limits

AI app calls count in the business's AI calls per day (Settings → AI). The connection signs in again by itself; after 30 days without use, connect again.

<!-- team -->
## For the One team (not published)

- Core module `apps/api/src/modules/operator/` (tools.ts registry + URL guard, engine.ts, mcp.ts OAuth + MCP, store.ts); migration 039.
- Transport: Streamable HTTP, POST only, JSON answers, stateless (no `Mcp-Session-Id`, GET 405). Protocol versions 2025-11-25 / 2025-06-18 / 2025-03-26. Origin header checked (own origin, claude.ai, chatgpt.com, env `MCP_ALLOWED_ORIGINS`).
- OAuth: issuer `<PUBLIC_APP_URL>/api`; metadata at `/api/.well-known/*` and the site root `/.well-known/oauth-*` (web rewrites); authorize = web page `/oauth/authorize`; token / register / revoke under `/api/oauth/*`. Access token 1 h, refresh 30 days rotated (a reused refresh token revokes the grant), codes 10 min once, only sha256 hashes stored. `resource` must be `<PUBLIC_APP_URL>/api/mcp`.
- Elicitation is not used on purpose: the approval must happen in One, not inside the AI app (which could auto-answer).
<!-- /team -->

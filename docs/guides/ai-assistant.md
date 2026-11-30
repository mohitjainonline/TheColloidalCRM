# AI assistant: setup guide

Ask questions in plain words ("Sharma Traders ka balance kitna hai?"), or paste a customer's message and get an order draft. It uses **your own** AI provider account: you choose the provider, the provider bills you directly, and One adds nothing on top.

## What you need

- An API key from one of: **OpenAI**, **Anthropic (Claude)**, **Google (Gemini)** or **Azure OpenAI**.
- For balances, order status and order drafts: the **Inventory** app. Without it, the assistant can still find customers and summarise what core knows.

## 1. Connect your AI provider

1. In One, open the **App Store**, add **AI assistant** and press **Finish setup**.
2. Choose the provider and type the **model name** exactly as your provider calls it (for example `gpt-4o-mini`, `claude-sonnet-4-5`, `gemini-2.0-flash`). For Azure, also the endpoint (`https://<resource>.openai.azure.com`), the deployment and the API version.
3. Paste the **API key** and save. Press **Test**: you should see "OK" with the model name.

Your key is stored encrypted. Nobody can read it back, not even you; to change it, connect again.

**Optional fallback:** add a second provider and set its role to **fallback**. It is used only when the first one fails (wrong key, overloaded, timeout), never for a request that was refused as unsafe or invalid, so the same text is not sent to a second provider without reason.

## 2. Use it

On the **Assistant** page:

- **Ask**: "balance of Sharma Traders", "status of ORD-00012", "overdue invoices", "find customer gupta". Answers come from your own records; the AI only decides which question you asked.
- **Order draft**: pick the customer, paste their message ("2 blue widget large aur 5 steel bolt"), press **Draft order**. You see each item matched to your products; fix anything unclear and press **Confirm**. Prices, GST, stock and credit are applied by One at that moment, never by the AI.
- **Cancel by asking**: "ORD-00012 cancel kar do, customer ne mana kiya" prepares a cancellation that you confirm.

## What the AI sees, and what it does not

- For questions and drafts the AI sees **only the text you typed**, plus the list of things it may do. It never sees your records.
- For a customer summary (available to integrations at `/v1/apps/ai/customers/<id>/summary`; a button on the customer page is not built yet) it sees exactly: business name and code, group, credit limit and payment terms, outstanding and overdue amounts, the last 10 orders (number, date, status, total) and the top products of the last 90 days. Not phone numbers, emails or GST numbers.
- **Nothing happens on its own.** Every order and every cancellation waits for you to confirm, and is checked again against your permissions when you do. A salesperson only ever finds their own customers.
- One keeps a usage log (how many requests and tokens, how long they took, errors), never the questions, answers or keys.

## Limits

Each workspace has limits so a mistake cannot run up your provider bill: by default 20 requests a minute, 500 a day and 500,000 tokens a day. Ask us to change them.

## Something is not working

- **"AI is not configured"**: step 1 is not done, or the key was removed.
- **"The AI provider rejected the API key"**: the key is wrong or expired. Fix it at the provider, connect again, and press **Test**; the connection is used again once the test passes.
- **"Daily AI … limit reached"**: the workspace's limit; it resets after 24 hours.
- **The answer "could not be understood"**: try again or rephrase; some small models do not follow instructions well, a larger model helps.

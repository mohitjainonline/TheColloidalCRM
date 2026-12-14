# AI assistant: setup guide

Ask questions in plain words ("Sharma Traders ka balance kitna hai?"), or paste a customer's message and get an order draft. It uses **your own** AI account: the AI company bills you directly, and One adds nothing on top.

## What you need

- An **OpenRouter** account (free to make; you can sign in with Google). OpenRouter gives one account for all the main AI models: Claude, Gemini, OpenAI. You add a little credit there and pay only for what you use.
- Or, if you already have one: an API key from **OpenAI**, **Anthropic (Claude)**, **Google (Gemini)** or **Azure OpenAI**.
- For balances, order status and order drafts: the **Inventory** app. Without it, the assistant can still find customers and summarise what core knows.

## 1. Connect your AI

**1. Free, no card: Google Gemini (one paste; best to start)**

1. In One, open the **App Store**, add **AI assistant** and press **Finish setup**. Under **Free, no card: Google Gemini** press **Get my free key**. Google's page opens: sign in with your Google account, press **Create API key** and copy it.
2. Paste it in One and press **Connect**. One picks the model and tests the key straight away.

Google's free tier has daily limits, and Google may use the questions on the free tier to improve its AI.

**2. One button: OpenRouter (free models, or paid Claude / Gemini / OpenAI)**

1. In One, open the **App Store**, add **AI assistant** and press **Finish setup**.
2. Keep the first model, **Free AI models** (no cost to use, up to 50 questions a day; OpenRouter may ask for a card or credit when you sign up), or pick a paid one (**Claude Haiku** is fast and costs the least), and press **Connect with OpenRouter**.
3. OpenRouter's own page opens. Sign in (or make an account), optionally set a spending limit, and press **Allow**.
4. You come back to One already connected. Press **Test** if you like.
5. Free models need nothing more. For paid models add credit at **openrouter.ai → Credits**; without credit OpenRouter refuses and the assistant says "Your AI account has no credit left".

Free models: 50 questions a day; after you add 10 dollars of credit once at OpenRouter, 1000 a day. When the day's limit is used up the assistant says so; it resets the next day. The companies giving free models may keep and use the questions to improve their AI, so for private business data choose a paid model.

You can change the model (free or paid) later in the same place. To stop, press **Disconnect** in One and delete the "One" key at **openrouter.ai → Keys**.

**With your own key (Advanced):**

1. Open **Advanced: use a key from OpenAI, Claude, Gemini or Azure** under the button.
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
- **"Your AI account has no credit left"**: add credit at openrouter.ai → Credits (or with your AI provider).
- **"The AI provider rejected the API key"**: the key is wrong or expired. Fix it at the provider, connect again, and press **Test**; the connection is used again once the test passes.
- **"Daily AI … limit reached"**: the workspace's limit; it resets after 24 hours.
- **The answer "could not be understood"**: try again or rephrase; some small models do not follow instructions well, a larger model helps.

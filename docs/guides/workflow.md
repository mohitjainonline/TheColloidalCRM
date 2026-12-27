# Workflows: the next step, by itself

Workflows do routine work for you. Each one says **when** (the trigger), **only if** (conditions) and **do** (steps).

## Start quickly: recipes
Open **Workflows → Recipes** and press **Add**:
- Order delivered → ask for a rating the next day
- Invoice due in 3 days → payment reminder with a pay link
- New lead → bell for the salesperson + welcome WhatsApp
- WhatsApp message with "price" or "rate" → send your price list
- Ticket solved → ask for a rating

Recipes start **switched off**. Recipes that send a WhatsApp template need you to pick an approved template first. Then switch the recipe on.

## When (triggers)
You can start a workflow when:
- a message comes in
- a new lead arrives
- a lead changes stage
- an order is made, or changes status
- an invoice is made
- an invoice comes due, or is overdue (pick how many days before or after the due date, and a time)
- a ticket opens or is solved
- a payment comes in
- at a set time, every day or every week

## Only if (conditions)
All conditions must hold. You can check:
- the message text: *contains* or *starts with*. Write `price|rate` to mean "either word".
- the customer's group
- the lead's stage, source, or one of your own lead fields
- the amount
- the hour or weekday

## Do (steps)
- **WhatsApp text or template.** WhatsApp's rules still apply:
  - text works only within 24 hours of the customer's last message
  - people who sent STOP are never messaged
- **Email**, from your connected mailbox.
- **AI reply**, written with your own AI key, either as a draft for your team or sent directly. Without a key the step is skipped and noted in the log.
- **Make a lead**, change its stage or owner, or **open a ticket**.
- **Bell**: a notification for your team or for the lead's salesperson.
- **Webhook**: a signed call to Zapier, Make, n8n or your own server. The secret is shown once.
- **Wait**: a number of minutes, e.g. 1440 = 1 day.

Placeholders fill in by themselves, for example `{{customer.name}}`, `{{order.number}}`, `{{invoice.number}}`, `{{invoice.due}}`, `{{pay_link}}`, `{{lead.name}}`, `{{message.text}}` and `{{ticket.number}}`.

## Safe by design
- **Try (dry run)** shows what would happen, without sending or changing anything.
- **Once per customer in X hours** stops a customer from getting the same message twice.
- **Hourly limits:** each workflow has its own (100 by default), and the whole business has 500.
- **Loop guard:** workflows that keep starting each other stop after 3 levels.
- **Whose rights:** a workflow runs with the rights of the person who last saved it or switched it on. If that person leaves, the workflow switches itself off.
- **Runs:** every run is listed under **Runs**, with what each step did. Runs are kept for 30 days.

Only people with the **workflow.manage** permission (owners and admins by default) can see and change workflows.

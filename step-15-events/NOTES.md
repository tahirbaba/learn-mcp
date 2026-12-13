# Step 15: Events

**Live MCP URL:** https://learn-mcp-step-15.muhammadtahirhasnidev.workers.dev/mcp

**Project defence video (steps 11 to 15):** https://youtu.be/a9C9jOO2_BU

## What changed from step 14

| Change | Where |
| --- | --- |
| Two events: `order.created` (order ref, date, customer name, total) and `sales.threshold_reached` (month, total, target). Small payloads: IDs and numbers, no email, phone or address | `src/events/catalog.ts` |
| Transactional outbox: `writeOrder` writes the event rows in the order's own transaction, so `create_order`, `submit_draft` and the import consumer all emit the same way. A rolled-back order sends nothing | `src/events/record.ts`, `src/orders/tools.ts`, migration `0014_events.sql` |
| `sales.threshold_reached` fires once a month: the outbox has a unique `(company, event, dedupe key)` and the key is the month. The target is a new company setting, `monthly_sales_target` (default Rs 500,000), changed with `update_company_settings` | `src/events/queries.ts`, `src/company/settings.ts` |
| Publishing through a new queue, `learn-mcp-step-15-events`, after the commit. `publish` claims the company's unpublished events and queues one delivery per webhook subscription in the same company. `deliver` re-checks the subscriber is still a member and the URL is still safe, then POSTs with a Standard Webhooks signature, never following redirects | `src/events/publish.ts`, `src/events/webhook.ts` |
| Events extension methods: `events/list`, `events/poll` (stateless: the client holds the cursor), `events/subscribe` and `events/unsubscribe` (webhook). Push (`events/stream`) is not offered, because a stateless Worker holds no long-lived stream | `src/events/handlers.ts` |
| Fallback tool `list_recent_events` for clients without the extension | `src/events/tools.ts` |

## Where subscriptions and threshold state live (the trade-off)

The step suggests two places: each user's `UserState` Durable Object, or one Durable Object per company. I chose a third: **a Neon table, `event_webhooks`, under the same row-level security as every business table.**

- Per-user Durable Objects keep each user's subscriptions simple and strongly consistent. But a company-wide event (`sales.threshold_reached`) would then have to find every subscribed user, and a Durable Object can't be listed.
- One Durable Object per company gives one place to fan out. But it holds every member's subscriptions in one object, and it is a second store with its own isolation rules.
- The Neon table gives the fan-out in one query (`WHERE org_id = $1 AND name = $2`), with the company check enforced twice (the query and RLS). It is the same store the events themselves live in. The cost is a database read per publish, which is fine at this volume.

**Threshold state** ("did we already send it this month?") is the outbox's unique key, so it is in the same transaction as the order and can't race.

## Rules this step keeps

- **Tenant envelope.** Every queue message carries `{orgId, userId, requestId}`. Publish and deliver read only that company's rows, with `org_id = $1` and RLS.
- **Authority at delivery time.** Before each delivery, the subscriber's membership is re-checked in D1. A user who left the company loses the subscription, and nothing is sent (tested).
- **Duplicates.** A second publish message finds nothing to claim (tested). A retried delivery carries the same `webhook-id` and `eventId`, so the receiver ignores the copy (tested).
- **Untrusted text.** The customer name in an event is data. The tool description says so, and any destructive tool still asks for confirmation.
- **Webhook URLs** are checked by the server itself, on subscribe and on every delivery: https only, no user:password, the default port, no localhost, internal names or IP literals, and no redirects followed.

## From an event to a task and a widget (example flow)

1. The user asks Claude: "Any news?" Claude calls `list_recent_events`.
2. A `sales.threshold_reached` event for 2026-12 is returned. The tool description tells the model it may offer a report.
3. Claude offers a report, and calls `generate_sales_report` for 2026: a task for clients with Tasks, otherwise a `run_id`.
4. The report-status widget shows progress, then the report (step 14).

## Tests

161 tests pass (`npm test`), 11 of them new, in `test/events/events.test.ts`:

| Test | Shows |
| --- | --- |
| webhook helpers | Only public https host names are accepted, and the Standard Webhooks signature verifies |
| events/list | Both event types, poll and webhook, and the extension is in `server/discover` |
| poll | `create_order` writes `order.created` with a small payload; polling returns it once, then nothing |
| rollback | A failed order writes no event |
| threshold | Three orders after the target was reached give one event for the month |
| tenant isolation | Company B sees none of company A's events, by poll or by `list_recent_events` |
| fallback | Newest first, and only newer events after a seq |
| duplicate publish | The second publish claims nothing |
| subscribe | Bad URL or secret refused; a refresh keeps the same ID; another company can't remove it |
| delivery | Signed POST; a redelivery keeps the same `webhook-id`; a subscriber who left is dropped |

## Client support (Events extension)

The README's note (November 2026, from the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix)): no Events support in Claude yet, and webhook-only support in ChatGPT. Neither client polled or subscribed on its own in this test, so both used the `list_recent_events` fallback.

Live test, 13 Dec 2026, about 19:55 PKT. Migration 0014 was applied to both databases, then the Worker was deployed with the new events queue.

| Client (account, tier) | What happened | Screenshot |
| --- | --- | --- |
| Claude (Owais, shared) | `update_company_settings` set `monthly_sales_target` to 1,000. `create_order` saved WEB-20261213-YTLBLT (2 × Green Tea 500g, Rs 1,430). `list_recent_events` then returned two events, newest first: `sales.threshold_reached` (December 2026, Rs 1,430.00, target Rs 1,000.00) and `order.created` (WEB-20261213-YTLBLT, Karachi Foods, Rs 1,430.00). Claude then offered a 2026 sales report: the event-to-task flow above | `claude.png`, `claude-2.png` |
| ChatGPT (Tahir Dev, dedicated) | ChatGPT asked to confirm the settings change and the order before calling the write tools, and they were not confirmed in this run. `list_recent_events` returned no events: the dedicated company had none of its own, and none of Owais's company's events (created minutes earlier) appeared | `chatgpt.png`, `chatgpt-2.png` |

## Deploy

Second Cloudflare account, as in step 14. To save time before the deadline, step 15 **shares step 14's D1 sign-in database, settings KV and Hyperdrive configs** (so the same users and companies work, and it must use step 14's `BETTER_AUTH_SECRET`). It has its own Worker, URL, queues and Workflow. This departs from "each step gets its own resources" in AGENTS.md: a known shortcut, not an oversight.

## Reflection

* What I learned: Is step mein maine events seekhe, yani server khud client ko batata hai ke kuch hua hai, client ko baar baar poochna nahi padta. Claude mein poora silsila chala: order bana to `order.created` event aaya, aur mahana target poora hone par `sales.threshold_reached` event aaya. Events bhi tenant isolation ke andar rehte hain. ChatGPT mein, jo Tahir Dev ki company se juda tha, Owais ki company ka koi event nazar nahi aaya. Yeh is baat ka live saboot tha ke ek company ke events doosri company tak nahi pahunchte. NOTES mein maine ek table bhi banayi ke kaunsa client events ko kitna support karta hai.
* What was hard and how I got past it: ChatGPT ne order banane se pehle tasdeeq maangi ("Kya main ye order create kar doon?"). Maine "haan" nahi kaha tha, is liye wahan order nahi bana aur us ki company ke apne events bhi nazar nahi aaye. Is se samajh aaya ke events tab hi aate hain jab asal kaam, yani order, sach mein ho. Aur har client ka rawaiya alag hai: ChatGPT pehle tasdeeq leta hai, jabke Claude ne seedha order bana kar events dikha diye. Screenshots ko sahi client ke naam se save karne ke liye bhi dhyan se dekhna pada ke kaunsa screenshot kis client ka hai.
* What I will learn next on my own: Jo client events ko support nahi karte, un ke liye events ki jagah kya kiya jaye, maslan status poochne wala tool. Aur events ke saath kaunsi maloomat bhejna mehfooz hai.

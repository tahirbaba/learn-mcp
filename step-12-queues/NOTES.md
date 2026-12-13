# Step 12 notes: Queues

**Live MCP URL:** https://learn-mcp-step-12.tahirbaba.workers.dev/mcp

## What changed from step 11

| Change | Where |
| --- | --- |
| Queue `learn-mcp-step-12-order-imports` (producer binding `ORDER_IMPORTS`, consumer in the same Worker) and its dead-letter queue `learn-mcp-step-12-order-imports-dlq` | `cloudflare.config.ts`, `src/index.ts` (`queue()` handler) |
| `bulk_import_orders`: checks a CSV (up to 500 rows, 64 KB), records the import, queues the rows in batches of 50 and returns an `import_id` straight away | `src/imports/tools.ts`, `src/imports/csv.ts` |
| `get_import_status`: rows saved, rows failed with reasons (first 10), rows waiting, finished or refused | `src/imports/tools.ts` |
| The consumer: re-checks the tenant envelope and the user's current membership, then saves each row idempotently | `src/imports/consumer.ts` |
| Neon migration `0011_order_imports.sql`: tables `imports` and `import_rows`, row-level security forced | `db/migrations/` |
| `create_order`'s write moved into `writeOrder(db, orgId, ...)`, shared by the consumer | `src/orders/tools.ts` |
| Tests: CSV checks, import through `/mcp` and the real `queue()` handler, redelivery, removal mid-import, wrong-company envelope, dead letter | `test/imports/imports.test.ts` |

## Design decisions

- **The tool returns fast; the work happens later.** `bulk_import_orders` only checks the file and queues it. A big import never runs inside one tool call, so the model gets an `import_id` in a second and polls `get_import_status`.
- **At-least-once delivery, so every write is idempotent.** Each row's outcome is recorded in `import_rows` with primary key `(org_id, import_id, row_no)` in the same transaction as its order. A redelivered message skips rows already recorded, so no order is created twice (tested by delivering the same message twice).
- **A bad row doesn't sink the batch.** Bad email, quantity, date or an unknown customer or product is recorded as a failed row with its reason; the good rows are saved. Only a database error retries the message (3 tries, 30 seconds apart), then it goes to the dead-letter queue, whose handler marks those rows failed so the import can still finish.
- **Authority at run time.** Every message carries the tenant envelope (`orgId`, `userId`, `requestId`). Before writing, the consumer resolves the tenant again from D1 (membership and role now, not when the import started). If the user was removed, the import is marked refused with a clear reason and the message is dropped; rows from earlier batches stay saved.
- **File uploads.** The CSV is passed as tool text (capped at 64 KB). For larger files the next step would be a pre-signed R2 upload under an `org:<orgId>:` key, with the queue message carrying only the key.

## Resources

- New: D1 `learn-mcp-step-12-auth`, KV `learn-mcp-step-12-settings`, queues `learn-mcp-step-12-order-imports` and `learn-mcp-step-12-order-imports-dlq`.
- **Reused (free-plan limits):** no new Neon branch or Hyperdrive config. Step 12 uses step 11's shared Hyperdrive (the `step-11` branch) and step 10's dedicated Hyperdrive, as step 11 does. Migration 0011 only adds two new tables, so steps 10 and 11 keep working. Step 12's companies have new org IDs in its own D1, so their rows stay apart by `org_id` and row-level security.

## Tenant isolation

- Messages carry the envelope; the consumer runs every query in a `forTenant` transaction for the envelope's company, and checks the import belongs to that company and user. A message naming another company's import writes nothing (tested).
- `get_import_status` only finds the caller's own imports; another company gets "No import with that ID was found" (tested).
- Removed user mid-import: first batch saved, second refused and not written (tested).
- The cross-tenant suite, tenant matrix (now 15 tables) and query check (`imports`, `import_rows`) all pass.

## Sample CSV for the live test

```csv
customer_email,product,quantity
orders@karachifoods.example,Green Tea 500g,2
orders@karachifoods.example,Gold Bar,1
orders@karachifoods.example,Sugar 1kg,0
orders@karachifoods.example,Sugar 1kg,4
```

Expected: 2 rows saved, rows 2 (no such product) and 3 (quantity) failed.

## Deploy

1. Created D1 `learn-mcp-step-12-auth`, KV `learn-mcp-step-12-settings` and the two queues (`npx cf queues create --queue-name ...`).
2. `npm run db:migrate -- prod`: applied `0011_order_imports.sql` to the shared database and the dedicated `stockroom_enterprise`.
3. Applied the D1 migrations (`--local`, then remote) and deployed with the secret from a temporary `--secrets-file`.
4. **Bug found on the first deploy:** the output listed only "Producer for learn-mcp-step-12-order-imports". The `triggers` block was missing from `cloudflare.config.ts`, so nothing would ever consume the queue. Added `triggers.queue(...)` for both queues and redeployed; the output then showed a Consumer for the queue and for the dead-letter queue. Lesson: read the deploy output, not only the tests (the tests call the `queue()` handler directly, so they could not catch a missing consumer).
5. Signed up both users, made Tahir Dev's company dedicated in D1, checked both IDs, seeded 180 orders into each and embedded the policies and products.

## Live results

The same CSV in both clients (4 rows: two good, Gold Bar that doesn't exist, and quantity 0).

| Client (company, tier) | What happened | Screenshot |
| --- | --- | --- |
| Claude (Owais, shared) | Import ran; status: 2 rows saved, row 2 failed (no product "Gold Bar"), row 3 failed (quantity must be 1 to 10,000) | `claude.png`, `claude-2.png` |
| ChatGPT (Tahir Dev, dedicated) | ChatGPT asked for confirmation first. Asking for status before confirming correctly returned "You haven't started any imports yet". After "yes": import started with status **Running, 4 waiting** (the rows were still in the queue), then a few seconds later finished with 2 saved and the same 2 failed rows | `chatgpt.png`, `chatgpt-2.png` |

## Reflection

TODO (three lines in your own words: what I learned, what was hard and how I got past it, what I will learn next on my own)

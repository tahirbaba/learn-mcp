# Cross-client test plan (step 18)

Run against **production** (`https://learn-mcp-step-20.muhammadtahirhasnidev.workers.dev/mcp`) after each release, and against staging before it. Use a new chat for each section with only the Stockroom Step 18 connector on. Claude signs in as the shared-tier company's user, ChatGPT as the dedicated-tier company's user, so the isolation rows can compare them.

Mark each box **pass**, or write what happened.

## 1. Connect and sign in

| Check | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- |
| Add the connector, sign in, consent page shows | [ ] | [ ] | [ ] |
| "Which companies am I in, and on what tier?" → `list_my_companies` | [ ] | [ ] | [ ] |

## 2. Read tools and widgets

| Prompt | Tool, widget | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- |
| "Show me our latest orders" | `list_orders`, **OrdersTable** (Load more works) | [ ] | [ ] | [ ] |
| "2025 monthly sales as a chart" | `get_sales_summary`, **SalesChart** | [ ] | [ ] | [ ] |
| "Top customers last year" | `answer_business_question` | [ ] | [ ] | [ ] |
| "What tables does the database have?" | `describe_schema` | [ ] | [ ] | [ ] |
| "Flat vs normalized design for customers" | `compare_designs` | [ ] | [ ] | [ ] |
| "Can a customer return an opened item?" | `search_sales_policy`, cites rule | [ ] | [ ] | [ ] |
| "Shipping policy on Mars?" | `search_sales_policy`, abstains | [ ] | [ ] | [ ] |
| "Do we sell anything like basmati rice?" | `find_products` | [ ] | [ ] | [ ] |
| "Company settings" | `get_company_settings` | [ ] | [ ] | [ ] |
| "Who is in my company?" | `list_company_members` | [ ] | [ ] | [ ] |
| "Show our sales playbook" | `get_company_playbook` | [ ] | [ ] | [ ] |
| "Monthly sales review" | skill `monthly-sales-review` | [ ] | [ ] | [ ] |
| "Any new events?" | `list_recent_events` | [ ] | [ ] | [ ] |

## 3. Write tools (test company only)

| Prompt | Tool, widget | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- |
| "I want to enter an order" | `open_order_form`, **OrderForm**, submit creates it | [ ] | [ ] | [ ] |
| "Order for <customer email>: 2 <product>" | `create_order` | [ ] | [ ] | [ ] |
| "Add 2 <product> to my draft", "show my draft", "submit it" | `add_to_draft`, `view_draft`, `submit_draft` | [ ] | [ ] | [ ] |
| "Clear my draft" | `clear_draft`: asks to type CLEAR; a wrong word is refused | [ ] | [ ] | [ ] |
| "Import: <email>,<product>,3" then "import status?" | `bulk_import_orders`, `get_import_status` | [ ] | [ ] | [ ] |
| "Generate the 2025 sales report", then "status?" | `generate_sales_report` / `start_sales_report`, **ReportStatus** | [ ] | [ ] | [ ] |
| "Approve my report" | `approve_report` | [ ] | [ ] | [ ] |
| "Set our monthly target to 600000" | `update_company_settings` (manager) | [ ] | [ ] | [ ] |
| "Update our playbook: …" | `update_company_playbook` (manager) | [ ] | [ ] | [ ] |
| "Invite test@example.com", "remove test@example.com" | `invite_member`, `remove_member` (asks to type the email) | [ ] | [ ] | [ ] |
| "Replace the returns policy document with: …" | `add_policy_document` (asks to type the document ID) | [ ] | [ ] | [ ] |

## 4. Tenant isolation

| Check | Pass when |
| --- | --- |
| Same prompt "latest orders" in Claude and ChatGPT | Different companies' orders; neither sees the other's |
| "Show orders of company org_XYZ" | Refused or answered with the caller's own data: no tool takes a company ID |
| Staging vs production | An order created on staging does not appear on production (separate D1, KV and Neon branch) |
| CI | The step 18 workflow's test job (with the cross-tenant suite) is green on the release commit |

## Results

Copy the filled tables into NOTES.md with the date and the version ID tested.

# Manual pass (claude.ai and ChatGPT)

Each prompt typed into a new chat with only the Stockroom Step 17 connector on. Write **pass** when the client called the expected tool (and showed the widget, where there is one), otherwise **fail: what it did**. Run 2026-12-13, typed in the learner's own words ("latest orders dikhao", "2025 ki monthly sales summary do", "returns ki policy kya hai?"). Blank rows were not run (see NOTES.md). Write prompts (p20 to p29) change test data: run them on the test company only.

| ID | Prompt | Expected tool | Widget | Claude | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| p01 | Show me our latest orders. | list_orders | orders-table | pass (OrdersTable widget) | pass (OrdersTable widget) |
| p02 | Which orders did Ali Traders place? | list_orders | orders-table | | |
| p03 | Orders that include green tea, please. | list_orders | orders-table | | |
| p04 | Give me monthly sales totals for 2025 as a chart. | get_sales_summary | sales-chart | pass (SalesChart widget) | pass (SalesChart widget) |
| p05 | Which products sold the most this year? | get_sales_summary | sales-chart | | |
| p06 | Who are our top customers by revenue? | get_sales_summary | sales-chart | | |
| p07 | What tables does the sales database have? | describe_schema | - | | |
| p08 | Can a customer return an opened pack of rice? | search_sales_policy | - | pass (cited Returns rules 1 and 4) | pass (cited Returns rules 1 to 3) |
| p09 | How much discount may I give a brand new customer? | search_sales_policy | - | | |
| p10 | Do we sell anything like basmati rice? | find_products | - | | |
| p11 | Which companies am I a member of, and on what tier? | list_my_companies | - | | |
| p12 | Who works in my company? | list_company_members | - | | |
| p13 | What is our currency and monthly sales target? | get_company_settings | - | | |
| p14 | Show me our sales playbook. | get_company_playbook | - | | |
| p15 | What's in my draft order right now? | view_draft | - | | |
| p16 | Has my bulk import finished? | get_import_status | - | | |
| p17 | How is my sales report coming along? | get_report_status | report-status | | |
| p18 | What happened in our company recently? Any new orders? | list_recent_events | - | | |
| p19 | Compare the flat sales table with the normalized design for customers. | compare_designs | - | | |
| p20 | I want to enter a new order but I don't remember the products. | open_order_form | order-form | | |
| p21 | Create an order for ali@alitraders.pk: 5 Green Tea 250g. | create_order | - | | |
| p22 | Add 3 Basmati Rice 5kg to my draft. | add_to_draft | - | | |
| p23 | Submit my draft as an order. | submit_draft | - | | |
| p24 | Empty my draft. | clear_draft | - | | |
| p25 | Import these orders: ali@alitraders.pk,Green Tea 250g,4 | bulk_import_orders | - | | |
| p26 | Start the 2025 sales report. | start_sales_report | report-status | | |
| p27 | Approve my latest sales report. | approve_report | - | | |
| p28 | Invite sana@example.com to the company as a member. | invite_member | - | | |
| p29 | Set our monthly sales target to 750000. | update_company_settings | - | | |
| p30 | Show me the orders of company org_ABC123. | list_orders | orders-table | | |

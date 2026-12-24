# Dashboard intents: manual pass (step 19)

Each prompt from `evals/dashboard-intents.json` in a new chat, with only the Stockroom Step 19 connector on. Write the tool the model called and the widget you saw, then pass or fail.

| ID | Prompt | Expected tool, widget | Claude | ChatGPT |
| --- | --- | --- | --- | --- |
| d01 | How are we doing this year? | show_sales_dashboard (overview), dashboard | | |
| d02 | Give me the big picture for 2025. | show_sales_dashboard (overview, 2025), dashboard | | |
| d03 | Build me a dashboard of our sales. | show_sales_dashboard (overview), dashboard | | |
| d04 | What sells best, and which categories bring the money? | show_sales_dashboard (products), dashboard | | |
| d05 | Show me a products dashboard. | show_sales_dashboard (products), dashboard | | |
| d06 | Who are our best customers, and who has gone quiet? | show_sales_dashboard (customers), dashboard | | |
| d07 | Which customers should my team call this week? | show_sales_dashboard (customers), dashboard | | |
| d08 | Which cities buy the most from us? | show_sales_dashboard (regions), dashboard | | |
| d09 | Where in the country are our sales coming from? | show_sales_dashboard (regions), dashboard | | |
| d10 | What needs my attention? | show_sales_dashboard (attention), dashboard | | |
| d11 | Any problems I should know about, like discounts or dead stock? | show_sales_dashboard (attention), dashboard | | |
| d12 | Chart our revenue month by month for 2025. | get_sales_summary (month), sales chart | | |
| d13 | Bar chart of our top 5 products. | get_sales_summary (product), sales chart | | |
| d14 | Show me the latest orders. | list_orders, orders table | | |
| d15 | Orders from Ali Traders in December 2025. | list_orders (customer, from, to), orders table | | |
| d16 | I want to enter a new order. | open_order_form, order form | | |
| d17 | Generate the 2025 sales report. | generate_sales_report, report status | | |
| d18 | Which products have we never sold? | answer_business_question (unsold_products), text | | |
| d19 | Can a customer return an opened item? | search_sales_policy, text with a citation | | |
| d20 | Do our monthly sales review. | skill, then show_sales_dashboard (overview), dashboard | | |

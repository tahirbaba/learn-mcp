---
name: monthly-sales-review
description: How to run a monthly or yearly sales review for the signed-in user's Stockroom company, with the sales tools and widgets, ending in a short summary with recommendations. Use when the user asks for a sales review, a month-end report, "how are we doing", or what to focus on next.
version: 1.1.0
---

# Monthly sales review

A repeatable review a sales manager can trust. Every number comes from a tool call for the
signed-in user's company; never estimate or invent figures, and never ask for or use a
company ID.

## 1. Load the company's own rules first

If the `company-playbook` skill is available, load it before anything else. It holds this
company's monthly sales target, product terms and sign-off steps. Compare results with
that target, and follow its sign-off steps before anything is sent outside the team.

## 2. Pull the numbers (in this order)

0. Step 19: start with `show_sales_dashboard` with `focus: "overview"`. It shows the
   **sales dashboard** widget (headline numbers, revenue by month, top products) in one
   call. If the user's question is narrower, pick that focus instead: `products`,
   `customers`, `regions`, or `attention` for "what needs my attention". Then use the
   calls below only for the detail the dashboard does not show.
1. `get_sales_summary` with `group_by: "month"` for the year (leave `year` out for the
   latest year with sales). This shows the **sales chart** widget; let the user see it.
2. `get_sales_summary` with `group_by: "product"` (limit 5) for the best sellers.
3. `get_sales_summary` with `group_by: "customer"` (limit 5) for the biggest customers.
4. Only if the user wants to see individual orders, or a month looks odd, call
   `list_orders` with `from`/`to` set to that month. This shows the **orders table**
   widget. Use its summary; don't page through every order.

## 3. Read the numbers

- The best and weakest month, and the change from the previous month.
- Each month against the playbook's monthly target, if one is set: met or missed, by how much.
- How much of revenue the top 3 products and top 3 customers bring in (concentration risk).
- Amounts are in the company's currency (Pakistani rupees unless its settings say
  otherwise). Round to the nearest rupee in the text.

## 4. Write the summary

Keep it under 200 words, in this shape:

1. **Headline**: one sentence with total revenue, orders and the trend.
2. **What went well**: two bullets with numbers.
3. **What to watch**: two bullets with numbers.
4. **Recommendations**: two or three concrete actions (a customer to call, a product to
   push or restock, a month to plan for), each tied to a number above.
5. **Sign-off**: if the playbook lists sign-off steps, end with them as a checklist.

## Don'ts

- Don't create, change or delete anything during a review: it is read-only.
- Don't compare with other companies; the tools only see this company's data.
- If a tool returns an error, say what failed and continue with what you have.

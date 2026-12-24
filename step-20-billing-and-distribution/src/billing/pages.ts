/**
 * Step 20: two plain pages outside the chat. /pricing lists the plans (the link in a
 * limit message points here); /billing/done is where Stripe Checkout returns after a
 * payment. Neither takes payment or shows company data. The numbers match the plans rows
 * in db/migrations/0015_billing.sql; change both together.
 */
const PLANS = [
  { name: "Free", price: "free", units: "300", rows: "100", reports: "one-year" },
  { name: "Pro", price: "$19 a month", units: "5,000", rows: "500", reports: "multi-year" },
  { name: "Business", price: "$99 a month", units: "50,000", rows: "500", reports: "multi-year" },
];

function html(title: string, body: string): Response {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title>
<style>body{font-family:system-ui,sans-serif;max-width:640px;margin:40px auto;padding:0 16px;color:#1a1a1a}table{border-collapse:collapse;width:100%}th,td{text-align:left;padding:8px;border-bottom:1px solid #ddd}.muted{color:#666}</style></head>
<body>${body}</body></html>`,
    {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
        "cache-control": "public, max-age=300",
      },
    },
  );
}

export function pricingPage(): Response {
  const rows = PLANS.map((p) => `<tr><td><b>${p.name}</b></td><td>${p.price}</td><td>${p.units}</td><td>${p.rows}</td><td>${p.reports}</td></tr>`).join("");
  return html(
    "Stockroom plans",
    `<h1>Stockroom Sales plans</h1>
<p class="muted">A unit is one tool call; an import costs 1 unit per 10 rows and a sales report 25 units per year it covers. Usage resets on the 1st of each month (UTC).</p>
<table><thead><tr><th>Plan</th><th>Price</th><th>Units a month</th><th>Rows per import</th><th>Reports</th></tr></thead><tbody>${rows}</tbody></table>
<p>To upgrade, a company admin asks in the chat: <b>"upgrade to Pro"</b>. Stripe's secure page opens, and the plan changes as soon as Stripe confirms the payment.</p>
<p class="muted">Payments run in Stripe test mode on this server: no real card is charged.</p>`,
  );
}

export function checkoutDonePage(): Response {
  return html(
    "Payment received",
    `<h1>Thank you</h1><p>Stripe is confirming your payment. Go back to the chat and ask <b>"what plan are we on?"</b>: it changes within a few seconds.</p>`,
  );
}

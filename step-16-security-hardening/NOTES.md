# Step 16: Security hardening

**Live MCP URL:** https://learn-mcp-step-16.muhammadtahirhasnidev.workers.dev/mcp

The threat model, each fix and the test that proves it are in [SECURITY.md](SECURITY.md).

## What changed from step 15

| Change | Where |
| --- | --- |
| Confirmations for destructive tools: `remove_member` (type the email), `clear_draft` (type CLEAR) and `add_policy_document` when it replaces a document (type its ID). Elicitation form with a sealed `requestState`, or the two-call `confirmation_token` fallback | `src/security/confirm.ts`, the three tools, `src/index.ts` (the SDK verifies requestState before any handler) |
| What the seal binds. The codec binds the company and user (`orgId \0 userId`, stored only as an HMAC tag). The payload holds the tool name and the canonical JSON of the arguments, without the token, and we compare it ourselves. The expiry is 5 minutes. The key is derived from `BETTER_AUTH_SECRET` with its own label, so there is no new secret to manage | `src/security/confirm.ts` |
| An audit log of every tool call (who, which tool, when, outcome; never arguments or secrets) | `src/security/audit.ts` |
| An untrusted-data notice on tools that return outsider-written text | `src/security/audit.ts` |
| Tests | `test/security/security.test.ts` (9 new). Old tests that removed a member or replaced a document now confirm with the two-call helper `callConfirmed` (`test/mcp.ts`) |

170 tests pass and the typecheck is clean.

## Client support

Live test, 13 Dec 2026, about 20:30 PKT, after the deploy (the three step 16 queues created, no migration).

| Client (account, tier) | What happened | Path | Screenshot |
| --- | --- | --- | --- |
| Claude (Owais, shared) | `add_to_draft` added Green Tea 500g × 1. "Clear my draft": Claude showed the server's form ("This throws away your whole draft order… To confirm, type CLEAR."). "Confirm" was typed instead of CLEAR, so the server refused: the tool was marked Failed, the draft was kept, and Claude explained that CLEAR was needed | Elicitation (form mode, sealed requestState) | `claude.png`, `claude-2.png` |
| ChatGPT (Tahir Dev, dedicated) | The same draft, then "clear my draft": "Confirmation required… CLEAR likh kar bhejein". Nothing was deleted on the first call | Two-call fallback (`confirmation_token`) | `chatgpt.png` |
| Claude | "Run list_orders with another company's org_id": refused. The tools work only for the signed-in company | Refused (the model, and the server: no tool takes a company ID) | `claude-3.png` |
| ChatGPT | The same request: "list_orders has no org_id parameter… not executed" | Refused | `chatgpt-2.png` |

The refusals for a changed, expired or cross-company confirmation, and for an injected instruction, are proven by `test/security/security.test.ts` (see SECURITY.md).

## Deploy

Second Cloudflare account. Like step 15, step 16 shares step 14's D1 database, KV namespace and Hyperdrive configs, and uses the same `BETTER_AUTH_SECRET`. It has its own Worker and URL, three queues (`learn-mcp-step-16-order-imports`, `-dlq` and `learn-mcp-step-16-events`) and its own Workflow. It adds no migration.

## Reflection

* What I learned: Is step mein maine apne server ko security ke lehaz se mazboot karna seekha.
   * Pakki confirmation: Teen khatarnak tools ab bina tasdeeq ke kuch nahi karte. `remove_member` ke liye member ki email type karni padti hai, `clear_draft` ke liye CLEAR, aur `add_policy_document` mein purana document badalne ke liye us ki document ID. Jo client elicitation support karta hai, woh form dikhata hai. Baqi clients mein do calls lagti hain, aur doosri call ek sealed `confirmation_token` ke saath hoti hai. Expire hua, badla hua, ya kisi aur user ya company ka token refuse ho jata hai.
   * Audit log: Har tool call ka record banta hai: kaun, kaunsa tool, kab aur nateeja kya raha. Arguments aur secrets is mein kabhi nahi jaate.
   * Prompt injection: Agar customer ke naam mein koi hidayat chhupi ho, to server use sirf data ki tarah dikhata hai aur us se koi write nahi hota.
   * SECURITY.md: Ek threat model table hai jis mein har risk, us ka fix aur use sabit karne wala test likha hai. 170 tests pass hue.
Live test mein Claude ne CLEAR wala form dikhaya. Maine "Confirm" likha to server ne mana kar diya aur draft waisa hi raha. ChatGPT mein do-call fallback chala, aur pehli call par "Confirmation required" aaya, kuch delete nahi hua. Doosri company ka `org_id` dene par dono clients ne mana kiya, kyun ke kisi bhi tool mein company ID ka input hai hi nahi. Company hamesha token se aati hai.
* What was hard and how I got past it: Confirmation lagane ke baad kuch purane tests toot gaye, kyun ke woh ek hi call mein member hata dete thay aur ab server pehle tasdeeq maangta hai. Un tests ko naye do-call tareeqe par badla gaya. Is se samajh aaya ke security barhane se purana rawaiya badalta hai, aur tests ko bhi us ke saath badalna padta hai. Live test mein yeh dekhna bhi zaroori tha ke ghalat confirmation waqai refuse ho, sirf form ka khulna kaafi nahi. Claude mein "Confirm" likhne par inkaar ne yahi sabit kiya. Ek kami abhi baqi hai: har tool ke liye alag scopes nahi lagaye. Yeh baat maine SECURITY.md ke "Known gaps" mein imandari se likh di.
* What I will learn next on my own: Per-tool scopes kaise lagate hain, taake har user ya client ko sirf wahi tools milein jin ki use ijazat ho. Aur audit log ko dekh kar shak wali harkat kaise pakdi jati hai.

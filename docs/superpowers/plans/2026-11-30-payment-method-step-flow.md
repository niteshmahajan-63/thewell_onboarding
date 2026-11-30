# Payment Method Step Flow (Onboarding) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add our own payment-method screen before the Stripe form, and create the due invoice as soon as the total is known, so customers can download it before paying. Everything follows the 5 steps of `checkout-surcharge-flow.pdf`, but keeps the current page design.

**Architecture:** We add a single backend operation, `ensureInvoice(recordId, quote)`. It makes sure the record has exactly one open invoice for the right total, reusing the current one or voiding it and creating a new one. Both the new `POST /prepare-invoice` and the existing `POST /pay` call it. The frontend becomes a small state machine, `method → details → review`. Each method gets its own deferred-mode Elements instance, restricted to that one payment method type.

**Tech Stack:** unchanged (NestJS 10, Prisma 6, stripe 18.3 `basil`, React + @stripe/react-stripe-js 3.7).

**Builds on:** `docs/superpowers/plans/2026-11-27-yeeld-surcharge.md` (branch `feat/yeeld-surcharge`, commit `1147cec`).

## Steps (from the PDF) → behaviour

| # | Step | Behaviour |
|---|---|---|
| 1 | Our payment-method screen | Options: **Card** (credit or debit) · **Bank account (ACH)** · **Bank transfer**. A disclosure sits under Card. "Continue" goes to step 2 or 3. |
| 2 | ACH / bank transfer | `prepare-invoice` (method, no token) creates the due invoice for the base amount. The Payment Element shows only that method. Pay → `/pay`. No fee. |
| 3 | Card details | The Payment Element shows the card form only. "Continue" creates a ConfirmationToken and calls `prepare-invoice` (card + token), which quotes Yeeld and ensures the invoice for that total. |
| 4 | Review (credit + fee > 0 only) | Shows Setup fee + Credit card surcharge (r%) + Total. Buttons: "Confirm and pay $Z" and "Choose a different payment method" (back to step 1). If the surcharge is 0 (debit, prepaid, or a state that bans fees), this screen is skipped and payment goes straight through. |
| 5 | Done | Existing success modal and receipt download, unchanged. |

**Due invoice:** it is created as soon as the method (and, for cards, the card) is known. "Download Invoice" is disabled until then, with the hint "Choose a payment method to get your invoice". Switching method voids and recreates the invoice **only when the total changes**: credit ↔ anything else. Moving between debit, ACH and bank transfer keeps the same invoice.

## Global Constraints

- Keep the current page design (THE WELL styling and layout). Only the steps match the PDF.
- One term everywhere: **"Credit card surcharge"** (screen, invoice line, receipt).
- Disclosure text, compliance-driven, appears on step 1 under Card and on step 4: `Credit cards only: a surcharge of up to 3% may apply and does not exceed our cost of card acceptance. No surcharge for debit cards, ACH or bank transfer.` The exact rate and amount appear on step 4.
- Yeeld decides the fee and the rate; no state rules are hard-coded. The customer location is the Zoho `zipCode` when present (country US), otherwise the card billing address (existing `SurchargeService.customerLocation`).
- Invoices created by this flow carry `metadata.source = 'onboarding-surcharge'`. Only invoices with that tag are reused. Any other open invoice (legacy) is voided (decision "option A", 2026-11-27).
- All money values are integer cents. The Link wallet stays disabled.
- Scope is `onboarding/` only. **No git commits** unless the user asks (memory rule). All work stays uncommitted on `feat/yeeld-surcharge`.

## Review Focus

1. **Card switch credit → debit after the review screen:** the invoice is voided and recreated at the base amount, and the total the customer pays equals the invoice. Test `ensureInvoice voids and recreates when total changes`.
2. **Debit card ↔ ACH ↔ bank transfer:** no new invoice and the same invoice number. Test `ensureInvoice reuses tagged open invoice with same total`.
3. **Pay with a pre-created due invoice and no PaymentIntent yet:** we create and attach our PaymentIntent, and no new invoice is made. Test `pay attaches a new PaymentIntent to the prepared invoice`.
4. **Legacy invoice (no tag) with the same total:** it is voided, never reused. Test `ensureInvoice voids untagged legacy invoice even when total matches`.
5. **Download before any invoice exists:** the response is a 404 with a clear message (no 500, no Slack). Test `downloadDueInvoice returns NotFound when no invoice yet`.

---

### Task 1: Allow a payment row before a PaymentIntent exists

**Files:** `backend/prisma/schema.prisma` (`StripePayments.clientSecret String? @unique`, `customerId` unchanged), then run `npx prisma migrate dev --name nullable_client_secret` (local dev DB only).

- [ ] Change the schema and run the migration. Expected: a migration with `ALTER COLUMN "client_secret" DROP NOT NULL`. `npm run build` is clean. `npx jest` stays green (47).

### Task 2: `ensureInvoice` + `POST /prepare-invoice`

**Files:** `backend/src/onboarding/onboarding.service.ts`, `backend/src/services/stripe.service.ts`, `backend/src/onboarding/dto/index.ts`, `backend/src/onboarding/onboarding.controller.ts`. Test: `backend/src/onboarding/prepare-invoice.spec.ts`.

**Interfaces:**
```ts
type PaymentMethodChoice = 'card' | 'us_bank_account' | 'customer_balance';
class PrepareInvoiceDto { recordId: string; method: PaymentMethodChoice; confirmationTokenId?: string; yeeldTransactionId?: string }
interface PreparedInvoice { quote: SurchargeQuote; invoiceId: string }
OnboardingService.prepareInvoice(dto: PrepareInvoiceDto): Promise<PreparedInvoice>
private OnboardingService.ensureInvoice(recordId: string, customerId: string, quote: SurchargeQuote): Promise<Stripe.Invoice>
SurchargeService.baseQuote(recordId: string): Promise<SurchargeQuote>   // surcharge 0, yeeldTransactionId null
StripeService.createSurchargedInvoice(...)  // adds metadata.source = 'onboarding-surcharge'
POST /api/onboarding/prepare-invoice -> ApiResponse<PreparedInvoice>
```

**`ensureInvoice` rules:**
- Read the existing row.
- If the row is blocked (`succeeded`/`processing`/`requires_action`, a paid invoice, or a PI that is processing or succeeded), throw `BadRequestException` (existing message).
- If the existing invoice is `open`, tagged, and `amount_due === quote.total`: return it.
- Otherwise: cancel our PI if one exists, void the open invoice, create a new tagged invoice, and store the row with `{ invoiceId, clientSecret: null, paymentId: null, paymentStatus: null, yeeldTransactionId, surchargeAmount, hostedInvoiceUrl }`.

**`prepareInvoice`:**
- Method `card` requires `confirmationTokenId`, otherwise `BadRequestException`. It calls `surchargeService.quote(...)`.
- Other methods call `baseQuote`.
- Then `ensureInvoice`.

- [ ] **Failing tests:**
  - `ensureInvoice reuses tagged open invoice with same total`
  - `ensureInvoice voids and recreates when total changes`
  - `ensureInvoice voids untagged legacy invoice even when total matches`
  - `prepareInvoice for ACH uses base amount without Yeeld`
  - `prepareInvoice for card requires a confirmation token`
  - `prepareInvoice refuses when already paid`
- [ ] Run `npx jest src/onboarding/prepare-invoice.spec.ts`. Expected: FAIL.
- [ ] Implement, run again. Expected: PASS. Run `npm run build`. Expected: clean.

### Task 3: `/pay` uses the prepared invoice

**Files:** `backend/src/onboarding/onboarding.service.ts` (replace `prepareExistingInvoice` with `ensureInvoice`), `backend/src/onboarding/pay.spec.ts`.

`pay` keeps the same order: guard, quote + compare. Then `ensureInvoice`. Then: if the row has our reusable PI (`metadata.invoiceId === invoice.id`), confirm it. Otherwise create and attach a PI, store the row (clientSecret, paymentId), confirm, and persist the confirmed status.

- [ ] **Failing tests:**
  - `pay attaches a new PaymentIntent to the prepared invoice`: the row has `invoiceId` and no `paymentId`, and the invoice is open, tagged and has a matching total. Expect no `createSurchargedInvoice`, and `createAttachedPaymentIntent` called with that invoice.
  - Update the existing reuse/void tests to the tag rule.
- [ ] Run the tests (FAIL), implement, run again (PASS). Expected: full `npx jest` green.

### Task 4: Download before an invoice exists

**Files:** `backend/src/onboarding/onboarding.service.ts` (`downloadDueInvoice` throws `NotFoundException('Choose a payment method to get your invoice.')` when there is no `invoiceId`). Test in `backend/src/onboarding/payment-status.spec.ts`.

- [ ] Failing test `downloadDueInvoice returns NotFound when no invoice yet`, then implement, then PASS.

### Task 5: Frontend steps

**Files:** `frontend/src/components/StripeCheckout.tsx`, `frontend/src/services/onboardingService.ts` (`prepareInvoice(req)`), `frontend/src/types/onboarding.types.ts`.

- Step state: `'method' | 'details' | 'review'`, plus `method: PaymentMethodChoice | null`.
- Step 1: three option cards in the existing style, the disclosure under Card, and a "Continue" button.
- Steps 2/3: `<Elements key={method} options={{ mode: 'payment', amount, currency: 'usd', paymentMethodTypes: [method] }}>`. Keep `wallets: { link: 'never' }`. A "Back" link returns to step 1.
- ACH/bank transfer: call `prepareInvoice({ recordId, method })` when Continue is clicked on step 1, which enables "Download Invoice". Pay creates the token, then `pay(...)` with `expectedSurcharge: 0`.
- Card: Continue creates the token and calls `prepareInvoice({ recordId, method: 'card', confirmationTokenId, yeeldTransactionId })`. If the surcharge is > 0, go to step 4. Otherwise call `pay` directly.
- Step 4: existing review box. "Confirm and pay" calls `pay`. "Choose a different payment method" resets to step 1. The next prepare voids the invoice only if the total changes.
- "Download Invoice" stays disabled until an invoice is prepared, with a hint. It also handles a 404 gracefully.
- [ ] Run `npm run build` and `npx eslint` on the changed files. Expected: no new errors.
- [ ] Manual test (test record with a WA ZIP in Zoho, `stripe listen --forward-to localhost:5001/api/webhook/stripe`):
  - ACH: download the invoice before paying, then pay. The **same invoice number** is paid.
  - Credit `4242`: review shows 3%. Download shows the invoice with the surcharge line. Pay.
  - Credit → "Choose a different payment method" → bank transfer: the old invoice is voided and a new base invoice is created.
  - Debit `4000 0566 5566 5556`: no review, base invoice.
  - Record with a CT ZIP: credit card, no review, no fee.

### Task 6: Docs

- [ ] Update the "Payment flow" section of `onboarding/CLAUDE.md` (uncommitted).

# Yeeld Credit Card Surcharge (Onboarding) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a Yeeld-calculated surcharge to credit card payments on the onboarding payment step. The surcharge appears as a separate line on the Stripe Invoice, and debit, ACH and bank transfer payments are never surcharged.

**Architecture:** The Payment Element moves to deferred mode, so no invoice is created on page load. On submit the frontend creates a Stripe ConfirmationToken. The backend reads the card details from the token, asks Yeeld for the surcharge, and the customer sees the total. On "Pay", the backend builds the invoice (setup fee plus a surcharge line), creates its own PaymentIntent, attaches it to the invoice with `invoices.attachPayment`, and then confirms it. The webhook keeps working the same way; it also tells Yeeld that the payment was captured.

**Tech Stack:** NestJS 10, Prisma 6 (PostgreSQL), `stripe` 18.3.0 (API `2025-06-30.basil`), `@nestjs/axios`, React + `@stripe/react-stripe-js` 3.7 / `@stripe/stripe-js` 7.4, jest + ts-jest (backend only).

**Spec:** No separate spec file. The design was agreed in conversation on 2026-11-27 and is summarized under "Design" below. Yeeld API facts come from https://docs.theyeeld.com/api-reference/surcharging.

**Scope:** `onboarding/` only. `checkout/` stays unchanged.

## Design

```
Page load      GET get-record (amount)  ->  <Elements mode="payment" amount currency="usd">
Submit         elements.submit() -> stripe.createConfirmationToken()
               POST /api/onboarding/calculate-surcharge {recordId, confirmationTokenId, yeeldTransactionId?}
                 -> {baseAmount, surcharge, total, surchargeRate, yeeldTransactionId}
Review         surcharge > 0: show "Setup fee $X + Credit card surcharge (r%) $Y = $Z" + Pay $Z
               surcharge = 0: skip straight to Pay
Pay            POST /api/onboarding/pay {recordId, confirmationTokenId, yeeldTransactionId?, expectedSurcharge, returnUrl}
                 backend: recalc surcharge (must equal expectedSurcharge, else 409)
                          void previous unpaid invoice (if any)
                          draft invoice + "Engagement Setup Fee" + "Credit card surcharge" item -> finalize
                          create PaymentIntent (amount = invoice.amount_due) -> attachPayment -> store DB row -> confirm
                 -> {clientSecret, status}
Frontend       requires_action -> stripe.handleNextAction({clientSecret}); else existing status UI
Webhook        payment_intent.succeeded: invoice from DB invoiceId; Yeeld capture if yeeldTransactionId
```

## Yeeld API (from their docs)

- Base URL: `https://api.theyeeld.com`. Auth header: `Authorization: Bearer ${YEELD_API_KEY}`.
- `POST /api/v1/surcharge/` body: `amount` (int cents, pre-tax, required), `currency: "usd"`, `vendor: "stripe"`, `paymentMethodType: "card"`, `cardBrand`, `cardFunding`, `country`, `stateProvince`, `postalCode`, `issuerCountry`, `transactionId` (to upsert an earlier calculation).
  Response: `surcharge` (int cents), `transactionId`, `details.surchargePercentageRate`, `calculationError {message,type}`, `calculationWarnings[]`.
- `POST /api/v1/surcharge/{transactionId}/capture` body: `amount` (total charged incl. surcharge, cents). Required after every successful payment that used a calculation.

## Global Constraints

- Backend env: `YEELD_API_KEY` (already in `backend/.env`) and `YEELD_API_URL` (default `https://api.theyeeld.com`). Never log or print either.
- Never send internal details to Yeeld: no Zoho IDs, emails or names. Send only amount, currency and card/location fields. The Yeeld `transactionId` is the only cross-reference.
- Surcharge applies only when `type === 'card'` **and** `card.funding === 'credit'`. Everything else returns `surcharge: 0` without calling Yeeld.
- All money values are integer cents end to end. `record.amount` (dollars) is converted once with `Math.round(amount * 100)`.
- Invoice line text is exact: `Engagement Setup Fee` (unchanged) and `Credit card surcharge (${rate}%)`.
- Payment method types stay `['card', 'us_bank_account', 'customer_balance']`, with the existing `customer_balance` bank_transfer options.
- New request fields must be declared in DTOs (`whitelist` + `forbidNonWhitelisted`).
- The user confirmed (2026-11-27) that the Stripe and Yeeld keys in `backend/.env` are test keys.
- The surcharge rate always comes from Yeeld (`details.surchargePercentageRate`). No rate is hard-coded in the code or env.
- Work on branch `feat/yeeld-surcharge` in the `onboarding` repo. Commit only the files a task lists; the pre-existing unstaged changes on `master` stay untouched.

## Review Focus

1. **Customer changes the card after seeing the surcharge** (credit to debit or the reverse): the new token is recalculated, and the total shown always matches what gets charged. Task 3 test `pay rejects when recalculated surcharge differs from expectedSurcharge`.
2. **Card declined, then retry:** if the total is unchanged, the same invoice and PaymentIntent are reused (no void). Only when the total changes is the old invoice voided and a new one created, so one record never has two payable invoices. Task 3 tests `pay reuses open invoice when total is unchanged` and `pay voids previous unpaid invoice when total changes`.
3. **Double-click on Pay, or Pay after a payment is already succeeded/processing:** no second charge is made. Task 3 test `pay refuses when record already succeeded or processing`.
4. **Webhook arrives before `/pay` returns:** the DB row is stored *before* confirm, so `findStripePayment(client_secret)` finds it. Task 3 test `stores payment row before confirming`.
5. **Yeeld down or returns `calculationError` for a credit card:** the payment is blocked with a clear message rather than charged without a surcharge, and the error is reported to Slack by the existing exception filter. Task 1 test `throws when Yeeld returns calculationError`.

---

### Task 0: Stripe test-mode spike (no production code)

Deferred-mode Payment Element plus a ConfirmationToken plus `customer_balance` is the riskiest assumption here. Prove it before building.

- [ ] **Step 1:** In a scratch script (not committed) using a Stripe **test** key: create a ConfirmationToken with test card `pm_card_visa` (`stripe.testHelpers.confirmationTokens.create({ payment_method: 'pm_card_visa' })`), then retrieve it and confirm that `payment_method_preview.card.brand`, `.funding` and `.country` and `payment_method_preview.billing_details.address` are present.
- [ ] **Step 2:** Create a draft invoice with one item and finalize it. Create a PaymentIntent for `amount_due` with `payment_method_types: ['card','us_bank_account','customer_balance']` and `customer`. Call `invoices.attachPayment(invoiceId, { payment_intent })`, then `paymentIntents.confirm(id, { confirmation_token, return_url })`.
  Expected: PI `succeeded`, invoice `paid`, invoice PDF shows the item.
- [ ] **Step 3:** In the browser (Task 5's deferred Elements), check that the "Bank transfer" tab still renders. If `customer_balance` does not work in deferred mode, stop and report to the user before continuing.

### Task 1: YeeldService (HTTP client)

**Files:**
- Create: `backend/src/services/yeeld.service.ts`
- Test: `backend/src/services/yeeld.service.spec.ts`
- Modify: `backend/src/onboarding/onboarding.module.ts`, `backend/src/webhook/webhook.module.ts` (add `YeeldService` provider; add `HttpModule` import to the webhook module if it is missing)

**Interfaces:**
- Produces:
  ```ts
  export interface YeeldSurchargeInput {
    amount: number; cardBrand?: string; cardFunding?: string; country?: string;
    stateProvince?: string; postalCode?: string; issuerCountry?: string; transactionId?: string;
  }
  export interface YeeldSurchargeResult { surcharge: number; transactionId: string; rate: number | null; }
  class YeeldService {
    calculateSurcharge(input: YeeldSurchargeInput): Promise<YeeldSurchargeResult>;
    capture(transactionId: string, amount: number): Promise<void>;
  }
  ```

- [ ] **Step 1: Write failing tests** with `HttpService.post` mocked (returning `of({ data })`):
  - `calculateSurcharge posts to /api/v1/surcharge/ with bearer key`: asserts URL `https://api.theyeeld.com/api/v1/surcharge/`, header `Authorization: 'Bearer test_key'`, body includes `amount: 10000, currency: 'usd', vendor: 'stripe', paymentMethodType: 'card', cardBrand: 'visa', cardFunding: 'credit'`, and omits undefined fields.
  - `maps response`: `{ surcharge: 300, transactionId: 'txn_1', details: { surchargePercentageRate: 3 } }` gives `{ surcharge: 300, transactionId: 'txn_1', rate: 3 }`.
  - `throws when Yeeld returns calculationError`: a response containing `calculationError: { message: 'x', type: 'y' }` rejects with an error whose message contains `Yeeld`.
  - `capture posts amount`: `capture('txn_1', 10300)` posts to `.../api/v1/surcharge/txn_1/capture` with body `{ amount: 10300 }`.
- [ ] **Step 2:** Run `npx jest src/services/yeeld.service.spec.ts`. Expected: FAIL (module not found).
- [ ] **Step 3: Implement** `YeeldService` using `HttpService` + `firstValueFrom`. Read `YEELD_API_KEY`/`YEELD_API_URL` from `process.env` in the constructor, the same way `StripeService` reads its key. Use a 10s timeout. Error messages must not contain the key.
- [ ] **Step 4:** Run the tests again. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(onboarding): add Yeeld surcharge client`.

### Task 2: Surcharge calculation endpoint

**Files:**
- Create: `backend/src/onboarding/surcharge.service.ts`, `backend/src/onboarding/surcharge.service.spec.ts`
- Modify: `backend/src/services/stripe.service.ts` (add `retrieveConfirmationToken`), `backend/src/onboarding/dto/index.ts`, `backend/src/onboarding/onboarding.controller.ts`, `backend/src/onboarding/onboarding.module.ts`

**Interfaces:**
- Consumes: `YeeldService.calculateSurcharge` (Task 1).
- Produces:
  ```ts
  StripeService.retrieveConfirmationToken(id: string): Promise<Stripe.ConfirmationToken>
  export interface SurchargeQuote { baseAmount: number; surcharge: number; total: number; surchargeRate: number | null; yeeldTransactionId: string | null; }
  SurchargeService.quote(recordId: string, confirmationTokenId: string, yeeldTransactionId?: string): Promise<SurchargeQuote>
  // DTO
  class CalculateSurchargeDto { recordId: string; confirmationTokenId: string; yeeldTransactionId?: string }
  // Route
  POST /api/onboarding/calculate-surcharge -> ApiResponse<SurchargeQuote>
  ```

- [ ] **Step 1: Write failing tests** (mock `OnboardingRepository.findRecordById` returning `{ amount: 100 }`, mock `StripeService`, mock `YeeldService`):
  - `credit card calls Yeeld`: token preview `{ type: 'card', card: { brand: 'visa', funding: 'credit', country: 'US' }, billing_details: { address: { country: 'US', state: 'WA', postal_code: '98039' } } }` makes Yeeld get called with `{ amount: 10000, cardBrand: 'visa', cardFunding: 'credit', issuerCountry: 'US', country: 'US', stateProvince: 'WA', postalCode: '98039' }`. With Yeeld returning 300, the result is `{ baseAmount: 10000, surcharge: 300, total: 10300, surchargeRate: 3, yeeldTransactionId: 'txn_1' }`.
  - `debit card skips Yeeld`: `funding: 'debit'` gives `surcharge: 0, total: 10000, yeeldTransactionId: null`, and Yeeld is not called.
  - `ACH skips Yeeld`: `type: 'us_bank_account'` gives surcharge 0, and Yeeld is not called.
  - `passes previous transactionId`: when `yeeldTransactionId: 'txn_1'` is given, Yeeld receives `transactionId: 'txn_1'`.
  - `rounds dollar amount`: `amount: 1234.56` gives `baseAmount: 123456`.
- [ ] **Step 2:** Run `npx jest src/onboarding/surcharge.service.spec.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `SurchargeService.quote`, `retrieveConfirmationToken` (`this.stripe.confirmationTokens.retrieve(id)`), `CalculateSurchargeDto` (IsString/IsNotEmpty, plus IsOptional for `yeeldTransactionId`), and the controller route using `createSuccessResponse(quote, 'Surcharge calculated successfully')`. Map fields as follows: `card.country` to `issuerCountry`, `billing_details.address.country` to `country`, `.state` to `stateProvince` and `.postal_code` to `postalCode`.
- [ ] **Step 4:** Run the tests. Expected: PASS. Run `npm run build`. Expected: no TS errors.
- [ ] **Step 5:** Commit: `feat(onboarding): add surcharge quote endpoint`.

### Task 3: Pay endpoint (invoice + own PaymentIntent)

**Files:**
- Modify: `backend/prisma/schema.prisma` (`StripePayments`: add `yeeldTransactionId String? @map("yeeld_transaction_id")` and `surchargeAmount Decimal? @map("surcharge_amount") @db.Decimal(10, 2)`), then run `npx prisma migrate dev --name add_yeeld_surcharge_fields`
- Modify: `backend/src/services/stripe.service.ts`, `backend/src/onboarding/onboarding.service.ts`, `backend/src/onboarding/dto/index.ts`, `backend/src/onboarding/onboarding.controller.ts`
- Test: `backend/src/onboarding/pay.spec.ts`

**Interfaces:**
- Consumes: `SurchargeService.quote` (Task 2), `OnboardingRepository.getStripePaymentRecord` / `storeStripePayment` (existing).
- Produces:
  ```ts
  StripeService.createSurchargedInvoice(recordId: string, customerId: string, baseAmount: number, surcharge: number, surchargeRate: number | null, yeeldTransactionId: string | null): Promise<Stripe.Invoice> // finalized
  StripeService.createAttachedPaymentIntent(invoice: Stripe.Invoice, recordId: string, yeeldTransactionId: string | null): Promise<Stripe.PaymentIntent> // created + attached, not confirmed
  StripeService.confirmPaymentIntent(id: string, confirmationTokenId: string, returnUrl: string): Promise<Stripe.PaymentIntent>
  StripeService.voidUnpaidInvoice(invoiceId: string): Promise<void> // voids if status 'open', no-op otherwise
  OnboardingService.pay(dto: PayDto): Promise<{ clientSecret: string; status: string }>
  class PayDto { recordId: string; confirmationTokenId: string; yeeldTransactionId?: string; expectedSurcharge: number; returnUrl: string }
  POST /api/onboarding/pay -> ApiResponse<{ clientSecret: string; status: string }>
  ```

- [ ] **Step 1: Write failing tests** for `OnboardingService.pay` with Stripe, Surcharge and repository mocked:
  - `pay rejects when recalculated surcharge differs from expectedSurcharge`: quote surcharge 300, expected 0, throws `ConflictException`, and no invoice is created.
  - `pay refuses when record already succeeded or processing`: an existing row with `paymentStatus: 'succeeded'` (and in a second case `'processing'`) throws `BadRequestException`.
  - `pay reuses open invoice when total is unchanged`: an existing row `{ invoiceId: 'in_old', paymentId: 'pi_old', paymentStatus: 'requires_payment_method' }` whose invoice is `open` with `amount_due === quote.total` results in `confirmPaymentIntent('pi_old', ...)`. `voidUnpaidInvoice` and `createSurchargedInvoice` are not called.
  - `pay voids previous unpaid invoice when total changes`: same row but `amount_due !== quote.total` results in `voidUnpaidInvoice('in_old')` before `createSurchargedInvoice`.
  - `stores payment row before confirming`: call order is `createAttachedPaymentIntent`, then `storeStripePayment({ zohoRecordId, clientSecret, customerId, invoiceId, paymentId, yeeldTransactionId, surchargeAmount: 3 })`, then `confirmPaymentIntent`.
  - `returns clientSecret and status`: confirm returning `{ status: 'requires_action', client_secret: 'cs' }` gives `{ clientSecret: 'cs', status: 'requires_action' }`.
- [ ] **Step 2:** Run `npx jest src/onboarding/pay.spec.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - `createSurchargedInvoice`: use the same `invoices.create` params as today's `createPaymentIntent` plus `auto_advance: false` and metadata `{ recordId, yeeldTransactionId }`. Add the `Engagement Setup Fee` item. If `surcharge > 0`, add a `Credit card surcharge (${rate}%)` item (fall back to `Credit card surcharge` when rate is null). Then finalize.
  - `createAttachedPaymentIntent`: `paymentIntents.create({ amount: invoice.amount_due, currency: 'usd', customer, payment_method_types, payment_method_options (customer_balance as today), metadata: { recordId, invoiceId, yeeldTransactionId } })`, then `invoices.attachPayment(invoice.id, { payment_intent: pi.id })`.
  - `voidUnpaidInvoice`: if the invoice status is `open`, call `invoices.voidInvoice`.
  - Order inside `pay`: guard, then quote and compare. Then, if the existing row has an `open` invoice with `amount_due === quote.total` and a PaymentIntent in `requires_payment_method`, confirm that PaymentIntent with the new token. Otherwise void the old invoice, then create the invoice, then the PI, then store, then confirm.
  - Add `StripeService.getInvoice` reuse (existing) and `StripeService.cancelPaymentIntent(id)` to cancel the old PI when its invoice is voided.
  - Remove the now-unused `createPaymentIntent` route, service method and `CreatePaymentIntentDto`.
- [ ] **Step 4:** Run the tests. Expected: PASS. Run `npm run build`. Expected: clean.
- [ ] **Step 5:** Commit: `feat(onboarding): pay endpoint with surcharge invoice line`.

### Task 4: Webhook — invoice from DB, Yeeld capture

**Files:**
- Modify: `backend/src/webhook/webhook.service.ts` (the `payment_intent.succeeded`, `requires_action`, `processing` and `payment_failed` branches)
- Test: `backend/src/webhook/webhook.service.spec.ts`

**Interfaces:**
- Consumes: `YeeldService.capture` (Task 1), the `yeeldTransactionId`/`invoiceId` columns (Task 3).

Our own PaymentIntent has no `invoice` field (API `basil` removed it). As a result the current code writes `invoiceId: null` / `hostedInvoiceUrl: null` over the stored values.

- [ ] **Step 1: Write failing tests:**
  - `succeeded uses invoiceId from DB row`: row `{ invoiceId: 'in_1', zohoRecordId: 'r1' }` results in `getInvoice('in_1')`, and the stored data includes `invoiceId: 'in_1'` and the invoice's `hosted_invoice_url`.
  - `succeeded captures in Yeeld`: row `yeeldTransactionId: 'txn_1'` with PI `amount_received: 10300` results in `capture('txn_1', 10300)`.
  - `no capture without yeeldTransactionId`.
  - `Yeeld capture failure does not fail the webhook`: capture rejects, the handler still returns `success: true`, and the error is passed to `SlackService.sendMessage`.
- [ ] **Step 2:** Run `npx jest src/webhook/webhook.service.spec.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** In every branch, the invoice comes from `recordExist.invoiceId`. Call capture after `storeStripePayment` in `succeeded`, inside its own try/catch.
- [ ] **Step 4:** Run `npm test`. Expected: all PASS.
- [ ] **Step 5:** Commit: `fix(onboarding): webhook reads invoice from DB and captures Yeeld surcharge`.

### Task 5: Frontend — deferred Elements, review step, disclosure

**Files:**
- Modify: `frontend/src/components/StripeCheckout.tsx`, `frontend/src/services/onboardingService.ts`, `frontend/src/types/onboarding.types.ts`

**Interfaces:**
- Consumes: `POST /onboarding/calculate-surcharge` and `POST /onboarding/pay` (Tasks 2 and 3).
- Produces: `calculateSurcharge(req: CalculateSurchargeRequest): Promise<SurchargeQuote>` and `pay(req: PayRequest): Promise<{ clientSecret: string; status: string }>`, following the existing service error-handling pattern. The `createPaymentIntent` client function is removed.

The frontend has no test runner, so verification is manual in Stripe test mode.

- [ ] **Step 1:** `StripeCheckout`: drop the `createPaymentIntent` effect and the `clientSecret` state. Elements options are `{ mode: 'payment', amount: Math.round(Number(amount) * 100), currency: 'usd', paymentMethodTypes: ['card','us_bank_account','customer_balance'], appearance }`. Render Elements once `amount` is known.
- [ ] **Step 2:** `CheckoutForm` state machine: `'entry' | 'review' | 'paying'`.
  - On submit: `elements.submit()`, then `stripe.createConfirmationToken({ elements, params: { payment_method_data: { billing_details: { email } }, return_url: window.location.href } })`, then `calculateSurcharge`. Pass the previous `yeeldTransactionId` if one exists.
  - If `surcharge > 0`, go to `review`. Otherwise call pay right away.
  - Review shows `Engagement Setup Fee $X`, `Credit card surcharge (r%) $Y` and `Total $Z`, plus "Pay $Z" and "Change payment method" (back to `entry`; the Payment Element keeps its input).
  - Pay: call `pay({ recordId, confirmationTokenId, yeeldTransactionId, expectedSurcharge, returnUrl })`. If `status === 'requires_action'`, call `stripe.handleNextAction({ clientSecret })`. Then reuse the existing `succeeded`/`processing`/`requires_action`/error handling and modal.
  - On a 409, show "The amount changed, please review again" and recalculate.
- [ ] **Step 3:** Disclosure under the Payment Element, always visible before Pay: `A surcharge applies to credit card payments only and does not exceed our cost of card acceptance. There is no surcharge for debit cards, ACH or bank transfer. The exact amount is shown before you pay.` The review screen shows the exact % from Yeeld (`surchargeRate`) and the dollar amount before the Pay button.
- [ ] **Step 4:** Run `npm run build` and `npm run lint` in `frontend/`. Expected: clean.
- [ ] **Step 5: Manual test** (Stripe test key, Yeeld test key, `stripe listen --forward-to localhost:5000/api/webhook/stripe`):

  | Case | Card / method | Expected |
  |---|---|---|
  | Credit | `4242 4242 4242 4242` (Visa credit) | review shows surcharge; invoice PDF has 2 lines; Yeeld capture logged |
  | Debit | `4000 0566 5566 5556` (Visa debit) | no review, no surcharge, 1 invoice line |
  | 3DS | `4000 0027 6000 3184` | challenge, then succeeded |
  | Decline then retry | `4000 0000 0000 0002`, then the debit card | first invoice voided; new invoice has no surcharge |
  | ACH | test bank, microdeposits | `requires_action` flow unchanged |
  | Change card | credit, then review, then "Change", then debit | total drops back to base |
- [ ] **Step 6:** Commit: `feat(onboarding): surcharge review step and disclosure on payment page`.

### Task 6: Env and docs

- [ ] Add `YEELD_API_KEY` and `YEELD_API_URL` to the Environment section of `onboarding/CLAUDE.md`, and update its "Payment flow" section to describe the new flow.
- [ ] Production rollout checklist (for the user): use a live Yeeld key; enter the cost-of-acceptance details in the Yeeld dashboard; run `prisma migrate deploy`; decide what happens to clients who already have an old open invoice. Under this plan, the next Pay voids that invoice and creates a new one.
- [ ] Commit: `docs(onboarding): document Yeeld surcharge flow`.

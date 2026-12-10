# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A client onboarding portal (production: `https://onboarding.thewell.solutions`). Each client receives a link `/<zohoRecordId>`. The app walks them through up to three steps, and Zoho decides which ones apply: sign an agreement (PandaDoc), pay (Stripe), and book an intake meeting (Calendly).

Two independent npm projects, with no root package.json:
- `backend/`: NestJS + Prisma (PostgreSQL) + Stripe + Socket.IO
- `frontend/`: React + Vite + Tailwind/shadcn (`src/components/ui`) + Stripe Payment Element

## Commands

Run each command from inside its own project folder.

Backend (`backend/`):
- `npm run start:dev`: watch mode. The server binds to `127.0.0.1:${PORT || 5000}`.
- `npm run build`, then `npm run start:prod` (`node dist/main`)
- `npm run lint` (eslint with `--fix`), `npm run format` (prettier)
- `npm test` (jest, `*.spec.ts` under `src`; `src/...` imports are mapped in the jest config); run one test with `npx jest path/to/file.spec.ts -t "name"`; e2e with `npm run test:e2e`. Unit specs cover the Yeeld client, the surcharge quote, `pay` and the Stripe webhook.
- Prisma: the client is generated to `backend/generated/prisma`, and `PrismaService` imports from there, not from `@prisma/client`. After editing `prisma/schema.prisma`, run `npx prisma migrate dev --name <name>`, or `npx prisma generate` to regenerate only.

Frontend (`frontend/`):
- `npm run dev`: Vite on port 8080. Port 8080 is the origin allowed by backend CORS.
- `npm run build` (`tsc -b && vite build`), `npm run lint`

## Environment

- `backend/.env` is loaded at startup by `ConfigModule` (`src/app.module.ts`). Changing a value needs a restart, not a rebuild. It holds Zoho Creator OAuth credentials, `DATABASE_URL`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SIGNING_KEY`, `CALENDLY_WEBHOOK_SIGNING_KEY`, the PandaDoc key, `SLACK_WEBHOOK_URL`, `YEELD_API_KEY` and optionally `YEELD_API_URL` (default `https://api.theyeeld.com`). The local Stripe key is a test key (`sk_test_`); check the prefix before any experiment, and never print `.env` contents.
- `frontend/.env.development` / `.env.production`: `VITE_API_URL`, `VITE_PUBLIC_BASE_PATH` (Vite `base`), `VITE_STRIPE_PUBLISHABLE_KEY`, `VITE_SOCKET_URL`. Code accesses these through `src/config/env.ts`.

## Architecture

**Zoho Creator is the source of truth.** `OnboardingService.getRecordById` fetches the Zoho Creator record (`services/zoho.service.ts`, Creator v2.1 data API with a refreshed OAuth token) and upserts it into the `clients` table. It then builds `client_steps` from the Zoho flags `Agreement_Required` / `Stripe_Required` / `Intake_Meeting_Required`. Step definitions live in the `onboarding_steps` table and are matched by name: `Agreement`, `Payment`, `Intake Meeting`. Those rows must already exist in the DB, otherwise the step is skipped with a warning. When a step completes, the code writes back to Zoho through `services/zoho-update.service.ts`.

**Payment flow (Stripe Invoices + our own PaymentIntent, with a Yeeld credit card surcharge):**
1. Step 1 is our own method screen in `components/StripeCheckout.tsx` (Card / Bank account (ACH) / Bank transfer, with the surcharge disclosure under Card). Despite the file name, it does not use Stripe Checkout. After a method is chosen, a deferred-mode Payment Element (`mode: 'payment'`, record amount, `usd`, `paymentMethodTypes: [method]`) is mounted in an `<Elements key={method}>`. Payment status, the socket and the modal live in the `usePaymentStatus` hook above it.
2. **Due invoice** = `POST /api/onboarding/prepare-invoice` → `OnboardingService.prepareInvoice` → `ensureInvoice`. ACH and bank transfer call it right after the method is chosen (`SurchargeService.baseQuote`, no fee). Card calls it after the card is entered, with a ConfirmationToken: `SurchargeService.quote` sends only `card` + `funding === 'credit'` to Yeeld (`services/yeeld.service.ts`; card/location fields only, location = the Zoho `zipCode`, else the card billing address). Everything else gets 0, and so does every card when the Zoho flag `Bypass_CC_Surcharge` is `Yes` (saved as `clients.bypass_cc_surcharge`; `isSurchargeBypassed`). Such a client also gets no surcharge disclosure on the page or in the invoice footer. Each method keeps its own invoice on the `stripe_payments` row: `cardInvoiceId` (card) and `bankInvoiceId` (ACH and bank transfer share one), and `invoiceId` points at the active one that `pay` and the webhook use. `ensureInvoice` reuses an open invoice tagged `metadata.source = 'onboarding-surcharge'` whose `amount_due` equals the total, trying this method's invoice first and then the other method's (so a debit card and ACH share one). Otherwise it creates a new tagged `send_invoice` invoice ("Engagement Setup Fee" + an optional "Credit card surcharge (r%)" line). Switching method **does not void** the other method's invoice, so going back to card offers the same card invoice again, also after a reload. A method's own invoice is voided only when its total changed (credit ↔ debit card). The other method's invoice is voided once a payment succeeds or is processing (`StripeService.voidUnusedInvoices`, in `pay` and the webhook). An unconfirmed PaymentIntent of ours on an invoice that is no longer active is cancelled. `GET /due-invoices` tells the page which methods have an open invoice, and `GET /download-due-invoice?method=` returns that method's invoice (the active one without `method`), with a 404 until it exists.
3. Every card payment shows a review before paying (fee + total, plus the surcharge % line only when the surcharge is above 0; "Choose a different payment method"), so the invoice can be downloaded first. `POST /api/onboarding/pay` → `OnboardingService.pay` recalculates the surcharge (409 if it differs from `expectedSurcharge`), runs `ensureInvoice`, then confirms our reusable PaymentIntent, or creates our own PaymentIntent for `amount_due`. It stores `client_secret`/`payment_id` **before** confirming with the token. A credit card surcharge is also sent as `amount_details.surcharge` (Stripe public preview: those PaymentIntent create/confirm calls use API version `StripeService.SURCHARGE_API_VERSION`). Stripe does not allow that field on invoice payments, so the PaymentIntent is attached to the invoice (`invoices.attachPayment`) only **after it succeeds**: in `pay` when it succeeds at once, otherwise in the webhook (`attachPaidPaymentIntent`, safe to repeat). Invoices carry `INVOICE_FOOTER` (the Dashboard default footer's Terms of Service line + the payment page's surcharge disclosure), which prints on the invoice and receipt PDFs; a footer set via the API replaces the Dashboard default, so keep the Terms line in it. The invoice itself allows only card + ACH, so its PDF and hosted page show no bank transfer details; bank transfer is paid through our PaymentIntent. `GET /download-invoice` (the hosted invoice page, used as the receipt) answers 404 until the invoice is paid, because that page also takes payments. `succeeded`/`processing`/`requires_action` rows block a new invoice or payment.
4. Payment results arrive through `POST /api/webhook/stripe`. `main.ts` mounts `express.raw` on that path for signature verification, so keep that ordering when touching body parsers. `WebhookService` handles the `payment_intent.*` events:
   - finds the `stripe_payments` row by `client_secret`; on `succeeded` it first attaches our PaymentIntent to `metadata.invoiceId` (a failure goes to Slack); the invoice comes from the row's `invoiceId` (PaymentIntents have no `invoice` field on API `basil`)
   - marks step 2 complete and updates Zoho
   - on `succeeded`, calls Yeeld capture for the row's `yeeldTransactionId`. Yeeld requires this; a failure goes to Slack and does not fail the webhook.
   - pushes `payment_succeeded` / `payment_failed` to the browser over Socket.IO
   - stores ACH microdeposit verification URLs (`requires_action`) in the DB and in Zoho

**Realtime:** `webhook/payment.gateway.ts` is a Socket.IO gateway on namespace `payments`. The browser emits `join` with `{ recordID }` and receives events in that room.

**Other webhooks:** `POST /api/webhook/calendly` uses the Zoho record ID passed in Calendly's `tracking.utm_content`.

**Errors:** `common/global-exception.filter.ts` and `common/slack.service.ts` report backend errors to Slack. The frontend `services/errorReportingService.ts` and `utils/globalErrorHandlers.ts` send client errors to `POST /api/onboarding/send-slack-message`.

**Validation:** the global `ValidationPipe` uses `whitelist` + `forbidNonWhitelisted`. Undeclared DTO fields are rejected with 400, so add new request fields to the DTOs in `onboarding/dto` / `webhook/dto`.

## Related project

`../checkout` is a sibling app with the same NestJS/React/Stripe structure, and the two apps share recent commits. Its `StripeService` additionally handles Stripe Subscriptions and subscription schedules, keyed on Zoho `Invoice_Type`. Changes to payment behavior often need to be mirrored there.

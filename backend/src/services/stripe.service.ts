import { Injectable, Logger } from "@nestjs/common";
import Stripe from 'stripe';

/** metadata.source on invoices created by the surcharge flow; only these are reused as the due invoice. */
export const INVOICE_SOURCE_TAG = 'onboarding-surcharge';

/**
 * Footer of the invoices this flow creates; Stripe prints it on the invoice PDF and the receipt PDF.
 * Setting a footer replaces the Dashboard's default footer, so its Terms of Service line is repeated here,
 * followed by the credit card surcharge disclosure shown on the payment page (StripeCheckout.tsx).
 */
const INVOICE_TERMS_LINE = 'Payment of invoice indicates agreement to our Terms of Service: https://thewell.solutions/terms-of-service/';
export const INVOICE_FOOTER = [
    INVOICE_TERMS_LINE,
    'Credit cards only: a surcharge of up to 3% may apply and does not exceed our cost of card acceptance. No surcharge for debit cards, ACH or bank transfer.',
].join('\n\n');
/** Footer for clients whose surcharge is bypassed in Zoho (Bypass_CC_Surcharge = Yes): no surcharge disclosure. */
export const INVOICE_FOOTER_NO_SURCHARGE = INVOICE_TERMS_LINE;

@Injectable()
export class StripeService {
    private readonly logger = new Logger(StripeService.name);
    private stripe: Stripe;

    constructor() {
        this.stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
    }

    /**
     * Retrieves a Stripe customer by their ID
     * @param customerId The ID of the Stripe customer
     * @returns The Stripe customer object
     */
    async getInvoice(invoiceId: string): Promise<Stripe.Invoice> {
        try {
            const invoice = await this.stripe.invoices.retrieve(invoiceId);
            return invoice;
        } catch (error) {
            throw new Error(`Failed to retrieve invoice: ${error.message}`);
        }
    }

    /** Methods our own PaymentIntent accepts (bank transfer included). */
    private static readonly PAYMENT_METHOD_TYPES: Stripe.PaymentIntentCreateParams['payment_method_types'] = ['card', 'us_bank_account', 'customer_balance'];
    /**
     * Methods set on the invoice itself. Bank transfer is left out so the invoice PDF and the hosted invoice
     * page show no bank account details: a bank transfer to those details would pay a total that may include
     * the credit card surcharge. Bank transfer is still paid through our own PaymentIntent, which is attached
     * to the invoice only after it succeeds.
     */
    private static readonly INVOICE_PAYMENT_METHOD_TYPES: Stripe.InvoiceCreateParams.PaymentSettings.PaymentMethodType[] = ['card', 'us_bank_account'];
    /**
     * Stripe's card surcharge field (`amount_details.surcharge`) is a public preview that needs this API
     * version (https://docs.stripe.com/payments/cards/surcharge). It is sent only on the PaymentIntent calls
     * of a surcharged payment; every other call keeps the SDK's default version.
     */
    static readonly SURCHARGE_API_VERSION = '2026-03-25.preview';
    private static readonly CUSTOMER_BALANCE_OPTIONS = {
        bank_transfer: { type: 'us_bank_transfer' as const },
        funding_type: 'bank_transfer' as const,
    };

    /**
     * Creates and finalizes the onboarding invoice: the setup fee plus, when there is one,
     * a separate credit card surcharge line. The invoice is paid by our own PaymentIntent
     * (see createPaymentIntent and attachPaidPaymentIntent), so Stripe does not auto-advance it.
     * Amounts are in cents.
     */
    async createSurchargedInvoice(
        recordId: string,
        customerId: string,
        baseAmount: number,
        surcharge: number,
        surchargeRate: number | null,
        yeeldTransactionId: string | null,
        surchargeDisclosure = true,
    ): Promise<Stripe.Invoice> {
        try {
            const invoice = await this.stripe.invoices.create({
                customer: customerId,
                collection_method: 'send_invoice',
                days_until_due: 0,
                auto_advance: false,
                footer: surchargeDisclosure ? INVOICE_FOOTER : INVOICE_FOOTER_NO_SURCHARGE,
                metadata: {
                    recordId: recordId,
                    source: INVOICE_SOURCE_TAG,
                    ...(yeeldTransactionId ? { yeeldTransactionId } : {}),
                },
                payment_settings: {
                    payment_method_types: StripeService.INVOICE_PAYMENT_METHOD_TYPES,
                },
            });

            await this.stripe.invoiceItems.create({
                customer: customerId,
                amount: baseAmount,
                currency: 'usd',
                invoice: invoice.id,
                description: 'Engagement Setup Fee',
            });

            if (surcharge > 0) {
                await this.stripe.invoiceItems.create({
                    customer: customerId,
                    amount: surcharge,
                    currency: 'usd',
                    invoice: invoice.id,
                    description: surchargeRate !== null ? `Credit card surcharge (${surchargeRate}%)` : 'Credit card surcharge',
                });
            }

            return await this.stripe.invoices.finalizeInvoice(invoice.id, { auto_advance: false });
        } catch (error) {
            throw new Error(`Failed to create invoice: ${error.message}`);
        }
    }

    /**
     * Creates an unconfirmed PaymentIntent of our own for the invoice total. It is not attached to the invoice
     * yet: Stripe's surcharge field is not available on invoice payments, so the PaymentIntent is attached only
     * after it succeeds (attachPaidPaymentIntent). A credit card surcharge (cents) is passed as
     * `amount_details.surcharge`; the amount already includes it.
     */
    async createPaymentIntent(invoice: Stripe.Invoice, recordId: string, yeeldTransactionId: string | null, surcharge: number): Promise<Stripe.PaymentIntent> {
        try {
            const params: Stripe.PaymentIntentCreateParams = {
                amount: invoice.amount_due,
                currency: 'usd',
                customer: typeof invoice.customer === 'string' ? invoice.customer : invoice.customer.id,
                payment_method_types: StripeService.PAYMENT_METHOD_TYPES,
                payment_method_options: {
                    customer_balance: StripeService.CUSTOMER_BALANCE_OPTIONS,
                },
                metadata: {
                    recordId: recordId,
                    invoiceId: invoice.id,
                    ...(yeeldTransactionId ? { yeeldTransactionId } : {}),
                },
            };
            if (surcharge > 0) {
                // Yeeld already caps the surcharge, so Stripe's own maximum check is not applied.
                (params as any).amount_details = { surcharge: { amount: surcharge, enforce_validation: 'disabled' } };
                return await this.stripe.paymentIntents.create(params, { apiVersion: StripeService.SURCHARGE_API_VERSION });
            }
            return await this.stripe.paymentIntents.create(params);
        } catch (error) {
            throw new Error(`Failed to create payment intent: ${error.message}`);
        }
    }

    /**
     * Attaches our succeeded PaymentIntent to its invoice, which marks the invoice paid. Safe to call more than
     * once (pay and the webhook both call it): an invoice that is already paid is left alone.
     */
    async attachPaidPaymentIntent(invoiceId: string, paymentIntentId: string): Promise<void> {
        const invoice = await this.stripe.invoices.retrieve(invoiceId);
        if (invoice.status === 'paid') {
            return;
        }
        try {
            await this.stripe.invoices.attachPayment(invoiceId, { payment_intent: paymentIntentId });
        } catch (error) {
            // Two callers at once: the other one attached it first.
            const again = await this.stripe.invoices.retrieve(invoiceId);
            if (again.status !== 'paid') {
                throw new Error(`Failed to attach payment ${paymentIntentId} to invoice ${invoiceId}: ${error.message}`);
            }
        }
    }

    /**
     * Confirms a PaymentIntent with a ConfirmationToken from the Payment Element. A surcharged PaymentIntent is
     * confirmed with the surcharge API version so its `amount_details.surcharge` is kept.
     * Stripe errors (e.g. card declines) are rethrown unchanged so callers can read `type`.
     */
    async confirmPaymentIntent(paymentIntentId: string, confirmationTokenId: string, returnUrl: string, surcharged: boolean): Promise<Stripe.PaymentIntent> {
        return this.stripe.paymentIntents.confirm(paymentIntentId, {
            confirmation_token: confirmationTokenId,
            return_url: returnUrl,
        }, surcharged ? { apiVersion: StripeService.SURCHARGE_API_VERSION } : undefined);
    }

    async cancelPaymentIntent(paymentIntentId: string): Promise<void> {
        try {
            await this.stripe.paymentIntents.cancel(paymentIntentId);
        } catch (error) {
            throw new Error(`Failed to cancel payment intent: ${error.message}`);
        }
    }

    /** Voids the invoice if it is still open; does nothing otherwise. */
    async voidUnpaidInvoice(invoiceId: string): Promise<void> {
        try {
            const invoice = await this.stripe.invoices.retrieve(invoiceId);
            if (invoice.status === 'open') {
                await this.stripe.invoices.voidInvoice(invoiceId);
            }
        } catch (error) {
            throw new Error(`Failed to void invoice: ${error.message}`);
        }
    }

    /**
     * Voids the per-method invoices (card, bank) that were not paid, once a payment goes through,
     * so only the paid invoice is left. Never throws: the payment itself is not affected.
     */
    async voidUnusedInvoices(record: { cardInvoiceId?: string | null; bankInvoiceId?: string | null } | null, paidInvoiceId: string): Promise<void> {
        const unused = [...new Set([record?.cardInvoiceId, record?.bankInvoiceId])].filter((id) => id && id !== paidInvoiceId);
        for (const id of unused) {
            try {
                await this.voidUnpaidInvoice(id);
            } catch (error) {
                this.logger.error(`Could not void unused invoice ${id}: ${error.message}`);
            }
        }
    }

    async getPaymentIntent(paymentIntentId: string): Promise<{ status: string, amount: number, currency: string }> {
        try {
            const paymentIntent = await this.stripe.paymentIntents.retrieve(paymentIntentId);
            return {
                status: paymentIntent.status,
                amount: paymentIntent.amount,
                currency: paymentIntent.currency
            };
        } catch (error) {
            throw new Error(`Failed to check payment status: ${error.message}`);
        }
    }

    async getPaymentMethod(paymentMethodId: string): Promise<string> {
        try {
            const paymentMethod = await this.stripe.paymentMethods.retrieve(paymentMethodId);
            if (paymentMethod.type === 'us_bank_account') {
                return 'ACH';
            } else if (paymentMethod.type === 'card') {
                return 'Credit Card/Debit Card';
            } else {
                return 'Bank Transfer';
            }
        } catch (error) {
            throw new Error(`Failed to retrieve payment method: ${error.message}`);
        }
    }

    async retrieveConfirmationToken(confirmationTokenId: string): Promise<Stripe.ConfirmationToken> {
        try {
            return await this.stripe.confirmationTokens.retrieve(confirmationTokenId);
        } catch (error) {
            throw new Error(`Failed to retrieve confirmation token: ${error.message}`);
        }
    }

    async retrievePaymentIntent(paymentId: string): Promise<Stripe.PaymentIntent> {
        try {
            const paymentIntents = await this.stripe.paymentIntents.retrieve(paymentId);
            return paymentIntents;
        } catch (error) {
            throw new Error(`Failed to retrieve payment intent: ${error.message}`);
        }
    }
}
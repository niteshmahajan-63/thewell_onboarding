import { Injectable, Logger } from "@nestjs/common";
import Stripe from 'stripe';

/** metadata.source on invoices created by the surcharge flow; only these are reused as the due invoice. */
export const INVOICE_SOURCE_TAG = 'onboarding-surcharge';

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

    private static readonly PAYMENT_METHOD_TYPES: Stripe.InvoiceCreateParams.PaymentSettings.PaymentMethodType[] = ['card', 'us_bank_account', 'customer_balance'];
    private static readonly CUSTOMER_BALANCE_OPTIONS = {
        bank_transfer: { type: 'us_bank_transfer' as const },
        funding_type: 'bank_transfer' as const,
    };

    /**
     * Creates and finalizes the onboarding invoice: the setup fee plus, when there is one,
     * a separate credit card surcharge line. The invoice is paid by our own PaymentIntent
     * (see createAttachedPaymentIntent), so Stripe does not auto-advance it.
     * Amounts are in cents.
     */
    async createSurchargedInvoice(
        recordId: string,
        customerId: string,
        baseAmount: number,
        surcharge: number,
        surchargeRate: number | null,
        yeeldTransactionId: string | null,
    ): Promise<Stripe.Invoice> {
        try {
            const invoice = await this.stripe.invoices.create({
                customer: customerId,
                collection_method: 'send_invoice',
                days_until_due: 0,
                auto_advance: false,
                metadata: {
                    recordId: recordId,
                    source: INVOICE_SOURCE_TAG,
                    ...(yeeldTransactionId ? { yeeldTransactionId } : {}),
                },
                payment_settings: {
                    payment_method_types: StripeService.PAYMENT_METHOD_TYPES,
                    payment_method_options: {
                        customer_balance: StripeService.CUSTOMER_BALANCE_OPTIONS,
                    },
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
     * Creates an unconfirmed PaymentIntent for the invoice total and attaches it to the invoice,
     * so the invoice is marked paid when the PaymentIntent succeeds.
     */
    async createAttachedPaymentIntent(invoice: Stripe.Invoice, recordId: string, yeeldTransactionId: string | null): Promise<Stripe.PaymentIntent> {
        try {
            const paymentIntent = await this.stripe.paymentIntents.create({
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
            });

            await this.stripe.invoices.attachPayment(invoice.id, { payment_intent: paymentIntent.id });

            return paymentIntent;
        } catch (error) {
            throw new Error(`Failed to create payment intent: ${error.message}`);
        }
    }

    /**
     * Confirms a PaymentIntent with a ConfirmationToken from the Payment Element.
     * Stripe errors (e.g. card declines) are rethrown unchanged so callers can read `type`.
     */
    async confirmPaymentIntent(paymentIntentId: string, confirmationTokenId: string, returnUrl: string): Promise<Stripe.PaymentIntent> {
        return this.stripe.paymentIntents.confirm(paymentIntentId, {
            confirmation_token: confirmationTokenId,
            return_url: returnUrl,
        });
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
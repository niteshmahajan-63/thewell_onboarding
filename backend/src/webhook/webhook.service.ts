import { Injectable, Logger } from '@nestjs/common';
import { PaymentGateway } from './payment.gateway';
import { ConfigService } from '@nestjs/config';
import { createHmac, timingSafeEqual } from 'crypto';
import { CalendlyWebhookPayload } from './dto/calendly.dto';
import { WebhookRepository } from './webhook.repository';
import Stripe from 'stripe';
import { StripeService } from '../services/stripe.service';
import { ZohoUpdateService } from 'src/services/zoho-update.service';
import { OnboardingRepository } from 'src/onboarding/onboarding.repository';
import { YeeldService } from '../services/yeeld.service';
import { SlackService } from '../common/slack.service';

@Injectable()
export class WebhookService {
    private readonly logger = new Logger(WebhookService.name);
    private readonly calendlyWebhookSecret: string;
    private readonly stripeWebhookSecret: string;
    private readonly stripeApiKey: string;

    constructor(
        private configService: ConfigService,
        private webhookRepository: WebhookRepository,
        private onboardingRepository: OnboardingRepository,
        private stripeService: StripeService,
        private paymentGateway: PaymentGateway,
        private readonly zohoUpdateService: ZohoUpdateService,
        private readonly yeeldService: YeeldService,
        private readonly slackService: SlackService,
    ) {
        // Initialize Calendly webhook secret
        this.calendlyWebhookSecret = this.configService.get<string>('CALENDLY_WEBHOOK_SIGNING_KEY');
        if (!this.calendlyWebhookSecret) {
            this.logger.warn('CALENDLY_WEBHOOK_SIGNING_KEY is not set in environment variables');
        }

        // Initialize Stripe webhook secret
        this.stripeWebhookSecret = this.configService.get<string>('STRIPE_WEBHOOK_SIGNING_KEY');
        if (!this.stripeWebhookSecret) {
            this.logger.warn('STRIPE_WEBHOOK_SIGNING_KEY is not set in environment variables');
        }

        // Initialize Stripe API key
        this.stripeApiKey = this.configService.get<string>('STRIPE_SECRET_KEY');
        if (!this.stripeApiKey) {
            this.logger.warn('STRIPE_SECRET_KEY is not set in environment variables');
        }
    }

    /**
     * Validates a Calendly webhook signature
     * @param signatureHeader The signature header from Calendly
     * @param body The webhook payload as a JSON string
     * @returns Whether the signature is valid
     */
    async validateCalendlySignature(signatureHeader: string, body: string): Promise<boolean> {
        if (!this.calendlyWebhookSecret) {
            this.logger.error('Cannot validate signature: CALENDLY_WEBHOOK_SIGNING_KEY is not set');
            return false;
        }

        if (!signatureHeader) {
            this.logger.warn('Missing Calendly webhook signature header');
            return false;
        }

        try {
            const signatureParts = {};
            signatureHeader.split(',').forEach(part => {
                const [key, value] = part.split('=');
                signatureParts[key] = value;
            });

            const timestamp = signatureParts['t'];
            const signature = signatureParts['v1'];

            if (!timestamp || !signature) {
                this.logger.warn('Invalid signature format from Calendly');
                return false;
            }

            const hmac = createHmac('sha256', this.calendlyWebhookSecret);
            const data = timestamp + '.' + body;
            hmac.update(data);
            const calculatedSignature = hmac.digest('hex');

            return timingSafeEqual(
                Buffer.from(calculatedSignature, 'hex'),
                Buffer.from(signature, 'hex')
            );
        } catch (error) {
            this.logger.error(`Error validating Calendly signature: ${error.message}`);
            return false;
        }
    }

    /**
     * Handle Calendly webhook event
     * @param payload The webhook payload from Calendly
     * @returns Response based on event type
     */
    async handleCalendlyEvent(payload: CalendlyWebhookPayload) {
        const eventType = payload?.event;

        switch (eventType) {
            case 'invitee.created':
                // Check if utm_content exists (which contains zohoRecordId)
                const zohoRecordId = payload.payload.tracking?.utm_content;

                if (!zohoRecordId) {
                    this.logger.warn('Missing zohoRecordId (utm_content) in Calendly payload');
                    return {
                        message: 'Cannot process Calendly event: missing zohoRecordId',
                        success: false
                    };
                }

                await this.webhookRepository.storeCalendlyBooking(zohoRecordId, payload.payload);

                return {
                    message: 'Calendly invitee.created event processed successfully',
                    success: true
                };

            default:
                this.logger.log(`Received unhandled Calendly event type: ${eventType}`);
                return {
                    message: 'Event received but not processed - event type not supported',
                    success: true
                };
        }
    }

    async validateStripeSignature(signature: string, body: string | Buffer): Promise<Stripe.Event | boolean> {
        if (!this.stripeWebhookSecret) {
            this.logger.error('Cannot validate Stripe signature: STRIPE_WEBHOOK_SIGNING_KEY is not set');
            return false;
        }

        if (!this.stripeApiKey) {
            this.logger.error('Cannot validate Stripe signature: STRIPE_SECRET_KEY is not set');
            return false;
        }

        if (!signature) {
            this.logger.warn('Missing Stripe webhook signature header');
            return false;
        }

        try {
            const stripe = new Stripe(this.stripeApiKey);

            const event = stripe.webhooks.constructEvent(
                body,
                signature,
                this.stripeWebhookSecret
            );

            this.logger.log(`Stripe signature verification succeeded for event: ${event.type}`);
            return event;
        } catch (error) {
            this.logger.error(`Error validating Stripe signature: ${error.message}`);
            // Log more details for debugging
            this.logger.debug(`Body type: ${typeof body}`);
            this.logger.debug(`Body length: ${body ? body.length : 0}`);
            return false;
        }
    }

    async handleStripeEvent(event: Stripe.Event) {
        const eventType = event.type;

        try {
            const paymentIntent = event.data.object as Stripe.PaymentIntent;
            let invoice = null;
            let formattedPaymentSource = '';
            const payment = 'Engagement Setup Fee';
            let recordExist = null;

            switch (eventType) {
                case 'payment_intent.succeeded':
                    this.logger.log('Stripe payment intent succeeded');

                    recordExist = await this.webhookRepository.findStripePayment(paymentIntent.client_secret);
                    if (recordExist) {
                        invoice = '';
                        // Our PaymentIntent is attached to its invoice only after it succeeds, which marks the invoice paid.
                        await this.attachPaidPaymentIntent(paymentIntent, recordExist);
                        invoice = await this.getRecordInvoice(recordExist);

                        if (typeof paymentIntent.payment_method === 'string') {
                            formattedPaymentSource = await this.stripeService.getPaymentMethod(paymentIntent.payment_method);
                        }

                        if (formattedPaymentSource === "Bank Transfer" || formattedPaymentSource === "ACH") {
                            this.paymentGateway.emitPaymentSucceededToRecord(recordExist.zohoRecordId,
                                {
                                    paymentId: paymentIntent.id
                                }
                            );

                            await this.onboardingRepository.updateStepCompletionStatus(recordExist.zohoRecordId, 2);
                        }

                        await this.webhookRepository.storeStripePayment({
                            clientSecret: paymentIntent.client_secret,
                            customerId: paymentIntent.customer,
                            paymentDate: new Date(paymentIntent.created * 1000),
                            paymentStatus: paymentIntent.status,
                            paymentId: paymentIntent.id,
                            payment: payment,
                            amount: paymentIntent.amount ? paymentIntent.amount / 100 : 0,
                            paymentSource: formattedPaymentSource,
                            invoiceId: invoice ? invoice.id : null,
                            hostedInvoiceUrl: invoice ? invoice.hosted_invoice_url : null,
                            createdAt: new Date(paymentIntent.created * 1000),
                            updatedAt: new Date()
                        });

                        // Before the Zoho update: Yeeld requires the capture, and a Zoho failure must not skip it.
                        await this.captureYeeldSurcharge(recordExist.yeeldTransactionId, paymentIntent.amount_received);

                        // Only the paid invoice is left; the one kept for the other method is voided.
                        if (invoice) {
                            await this.stripeService.voidUnusedInvoices(recordExist, invoice.id);
                        }

                        await this.zohoUpdateService.updateStripePayment(recordExist.zohoRecordId);

                        return {
                            message: 'Stripe payment_intent.succeeded event processed successfully',
                            success: true
                        };
                    }
                    break;
                case 'payment_intent.requires_action':
                    this.logger.log('Stripe payment intent requires action');

                    recordExist = await this.webhookRepository.findStripePayment(paymentIntent.client_secret);
                    if (recordExist && recordExist.paymentStatus !== 'requires_action') {
                        invoice = '';

                        if (paymentIntent.next_action?.verify_with_microdeposits?.hosted_verification_url !== undefined) {
                            invoice = await this.getRecordInvoice(recordExist);

                            if (typeof paymentIntent.payment_method === 'string') {
                                formattedPaymentSource = await this.stripeService.getPaymentMethod(paymentIntent.payment_method);
                            }

                            await this.webhookRepository.storeStripePayment({
                                clientSecret: paymentIntent.client_secret,
                                customerId: paymentIntent.customer,
                                paymentDate: new Date(paymentIntent.created * 1000),
                                paymentStatus: paymentIntent.status,
                                paymentId: paymentIntent.id,
                                payment: payment,
                                amount: paymentIntent.amount ? paymentIntent.amount / 100 : 0,
                                paymentSource: formattedPaymentSource,
                                invoiceId: invoice ? invoice.id : null,
                                hostedInvoiceUrl: invoice ? invoice.hosted_invoice_url : null,
                                createdAt: new Date(paymentIntent.created * 1000),
                                updatedAt: new Date()
                            });

                            await this.webhookRepository.storeMicrodepositUrl(recordExist.zohoRecordId, paymentIntent.next_action.verify_with_microdeposits.hosted_verification_url);

                            await this.zohoUpdateService.updateMicroDepositUrl(recordExist.zohoRecordId, paymentIntent.next_action.verify_with_microdeposits.hosted_verification_url);
                        }

                        return {
                            message: 'Stripe payment_intent.requires_action event processed successfully',
                            success: true
                        };
                    }
                    break;
                case 'payment_intent.payment_failed':
                    this.logger.error('Stripe payment intent failed');

                    recordExist = await this.webhookRepository.findStripePayment(paymentIntent.client_secret);
                    if (recordExist) {
                        const errorMessage = paymentIntent.last_payment_error
                            ? paymentIntent.last_payment_error.message
                            : 'Unknown error';
                        const actualPaymentMethod = paymentIntent.last_payment_error?.payment_method?.type
                            || paymentIntent.payment_method_types?.[0]
                            || 'unknown';

                        formattedPaymentSource = this.formatPaymentSource(actualPaymentMethod);

                        invoice = '';
                        invoice = await this.getRecordInvoice(recordExist);

                        const stripePayment = await this.webhookRepository.findStripePayment(paymentIntent.client_secret);
                        if (stripePayment && stripePayment.zohoRecordId) {
                            this.paymentGateway.emitPaymentErrorToRecord(stripePayment.zohoRecordId, {
                                paymentId: paymentIntent.id,
                                error: errorMessage
                            });
                        }

                        await this.webhookRepository.storeStripePayment({
                            clientSecret: paymentIntent.client_secret,
                            paymentDate: new Date(paymentIntent.created * 1000),
                            paymentStatus: 'failed',
                            paymentId: paymentIntent.id,
                            payment: payment,
                            amount: paymentIntent.amount ? paymentIntent.amount / 100 : 0,
                            paymentSource: formattedPaymentSource,
                            invoiceId: invoice ? invoice.id : null,
                            hostedInvoiceUrl: invoice ? invoice.hosted_invoice_url : null,
                            errorMessage: errorMessage,
                            createdAt: new Date(paymentIntent.created * 1000),
                            updatedAt: new Date()
                        });

                        return {
                            message: 'Payment intent failed event handled',
                            success: true
                        };
                    }
                    break;
                case 'payment_intent.processing':
                    this.logger.log('Stripe payment intent is processing');

                    recordExist = await this.webhookRepository.findStripePayment(paymentIntent.client_secret);
                    if (recordExist) {
                        invoice = '';
                        invoice = await this.getRecordInvoice(recordExist);

                        if (typeof paymentIntent.payment_method === 'string') {
                            formattedPaymentSource = await this.stripeService.getPaymentMethod(paymentIntent.payment_method);
                        }

                        await this.webhookRepository.storeStripePayment({
                            clientSecret: paymentIntent.client_secret,
                            paymentDate: new Date(paymentIntent.created * 1000),
                            paymentStatus: paymentIntent.status,
                            paymentId: paymentIntent.id,
                            payment: payment,
                            amount: paymentIntent.amount ? paymentIntent.amount / 100 : 0,
                            paymentSource: formattedPaymentSource,
                            invoiceId: invoice ? invoice.id : null,
                            hostedInvoiceUrl: invoice ? invoice.hosted_invoice_url : null,
                            errorMessage: null,
                            createdAt: new Date(paymentIntent.created * 1000),
                            updatedAt: new Date()
                        });
                    }
                    break;
                default:
                    this.logger.log(`Received unhandled Stripe event type: ${eventType}`);
                    return {
                        message: 'Event received but not processed - event type not supported',
                        success: true
                    };
            }
        } catch (error) {
            this.logger.error(`Error processing Stripe payment intent: ${error.message}`);
            if (event?.data?.object) {
                this.logger.debug(`PaymentIntent ID: ${(event.data.object as any).id || 'unknown'}`);
            }

            return {
                message: `Failed to process Stripe payment intent: ${error.message}`,
                success: false
            };
        }
    }

    /**
     * The invoice for a payment row. Our PaymentIntents are attached to the invoice after they succeed rather
     * than created by it, so the PaymentIntent has no `invoice` field; the invoice id is stored on the row.
     */
    private async getRecordInvoice(record: { invoiceId?: string | null }): Promise<Stripe.Invoice | null> {
        return record?.invoiceId ? this.stripeService.getInvoice(record.invoiceId) : null;
    }

    /**
     * Attaches a succeeded PaymentIntent of ours to the invoice it was created for (metadata.invoiceId).
     * pay already does this for payments that succeed at once; this covers ACH, 3DS and retries.
     * A failure is reported to Slack but never fails the webhook: the payment itself has succeeded.
     */
    private async attachPaidPaymentIntent(paymentIntent: Stripe.PaymentIntent, record: { zohoRecordId: string }): Promise<void> {
        const invoiceId = paymentIntent.metadata?.invoiceId;
        if (!invoiceId) {
            return;
        }
        try {
            await this.stripeService.attachPaidPaymentIntent(invoiceId, paymentIntent.id);
        } catch (error) {
            this.logger.error(`Attaching payment ${paymentIntent.id} to invoice ${invoiceId} failed: ${error.message}`);
            await this.slackService.sendMessage(`Payment ${paymentIntent.id} for record ${record.zohoRecordId} succeeded but could not be attached to invoice ${invoiceId}: ${error.message}`);
        }
    }

    /**
     * Tells Yeeld the surcharged payment was captured. A failure is reported to Slack but never
     * fails the webhook, since the customer's payment itself has succeeded.
     */
    private async captureYeeldSurcharge(yeeldTransactionId: string | null, amountReceived: number): Promise<void> {
        if (!yeeldTransactionId) {
            return;
        }
        try {
            await this.yeeldService.capture(yeeldTransactionId, amountReceived);
            this.logger.log(`Yeeld surcharge captured for ${yeeldTransactionId}`);
        } catch (error) {
            this.logger.error(`Yeeld capture failed for ${yeeldTransactionId}: ${error.message}`);
            await this.slackService.sendMessage(`Yeeld surcharge capture failed for transaction ${yeeldTransactionId} (amount ${amountReceived}): ${error.message}`);
        }
    }

    private formatPaymentSource(paymentType: string): string {
        switch (paymentType) {
            case 'card':
                return 'Credit Card/Debit Card';
            case 'us_bank_account':
                return 'ACH';
            default:
                return 'Bank Transfer';
        }
    }
}

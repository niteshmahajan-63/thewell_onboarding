import { Injectable, Logger, BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import Stripe from 'stripe';
import { StripeService, INVOICE_SOURCE_TAG } from '../services/stripe.service';
import { OnboardingRepository } from './onboarding.repository';
import { PandaDocService } from '../services/panda-doc.service';
import { ZohoService } from '../services/zoho.service';
import { SlackService, ErrorInfo } from 'src/common/slack.service';
import { SendSlackMessageDto, PayDto, PrepareInvoiceDto, PaymentMethodChoice } from './dto';
import { SurchargeService, SurchargeQuote, isSurchargeBypassed } from './surcharge.service';

export interface PreparedInvoice {
	quote: SurchargeQuote;
	invoiceId: string;
}

/** Which per-method invoice a payment uses: card, or bank (ACH and bank transfer share one). */
type InvoiceSlot = 'card' | 'bank';
import { ZohoUpdateService } from 'src/services/zoho-update.service';

@Injectable()
export class OnboardingService {
	private readonly logger = new Logger(OnboardingService.name);

	constructor(
		private readonly zohoService: ZohoService,
		private readonly onboardingRepository: OnboardingRepository,
		private readonly stripeService: StripeService,
		private readonly pandaDocService: PandaDocService,
		private readonly slackService: SlackService,
		private readonly zohoUpdateService: ZohoUpdateService,
		private readonly surchargeService: SurchargeService,
	) { }

	/*
	 * Get a record by ID from Zoho and upsert it in the database
	 * @param recordId - The Zoho record ID
	 * @returns {Promise<Record<string, any>>} - The record data with database ID
	 * @throws {Error} - If there is an error during the upsert operation
	 */
	async getRecordById(
		recordId: string,
	): Promise<Record<string, any>> {
		// Get the record from Zoho
		const zohoRecord = await this.zohoService.getRecordById(recordId);

		// Extract needed fields from the Zoho response
		const clientData = {
			zohoRecordId: zohoRecord.ID,
			dealId: zohoRecord.Deal_ID || null,
			dealName: zohoRecord.Deal_Name || null,
			contactId: zohoRecord.Contact_ID || null,
			contactName: zohoRecord.Contact_Name || null,
			companyId: zohoRecord.Company_ID || null,
			companyName: zohoRecord.Company_Name || null,
			pandaDocId: zohoRecord.PandaDoc_ID || null,
			agreementId: zohoRecord.Agreement_ID || null,
			agreementName: zohoRecord.Agreement_Name || null,
			agreementRequired: zohoRecord.Agreement_Required || null,
			paymentLink: zohoRecord.Payment_Link || {},
			stripeRequired: zohoRecord.Stripe_Required || null,
			intakeMeetingRequired: zohoRecord.Intake_Meeting_Required || null,
			stripeCustomerId: zohoRecord.Stripe_Customer_Id || null,
			pandadocAgreementCompleted: zohoRecord.Pandadoc_Agreement_Completed || null,
			stripePaymentCompleted: zohoRecord.Stripe_Payment_Completed || null,
			amount: zohoRecord.Amount || null,
			calendlyBookingURL: zohoRecord.Calendly_Booking_URL.value || null,
			customerEmail: zohoRecord.Customer_Email || null,
			deactivatedLink: zohoRecord.Deactivated_Link || null,
			customPandadocURL: zohoRecord.Custom_Pandadoc_URL.value || null,
			microdepositUrl: zohoRecord.Microdeposit_URL || {},
			zipCode: OnboardingService.normalizeZipCode(zohoRecord.Zip_Code),
			bypassCcSurcharge: zohoRecord.Bypass_CC_Surcharge || null,
			zohoAddedTime: zohoRecord.Added_Time || null,
		};
		// Computed from the fresh Zoho values so the frontend gets it even if the upsert fails.
		const surchargeBypassed = isSurchargeBypassed(clientData);

		try {
			// Upsert the record in the database using the repository
			const savedClient = await this.onboardingRepository.upsertClient(clientData);

			this.logger.log(`Record ${recordId} saved/updated in the database with id: ${savedClient.id}`);

			// Add or update client steps based on required fields
			await this.createOrUpdateClientSteps(zohoRecord);

			// Return the combined data (with database id and the normalized zip code included).
			// The frontend sends zipCode to Stripe as the card billing ZIP instead of asking for it.
			return { ...zohoRecord, dbId: savedClient.id, zipCode: clientData.zipCode, surchargeBypassed };
		} catch (error) {
			this.logger.error(`Failed to save/update record in database: ${error.message}`);
			// Return the Zoho data even if database operation fails
			return { ...zohoRecord, zipCode: clientData.zipCode, surchargeBypassed };
		}
	}

	/**
	 * Creates or updates client steps based on the zoho record's required fields
	 * @param zohoRecord - The Zoho record containing the required fields
	 * @returns {Promise<void>}
	 * @throws {Error} - If there is an error during the creation or update of client steps
	 */
	private async createOrUpdateClientSteps(zohoRecord: Record<string, any>): Promise<void> {
		const recordId = zohoRecord.ID;

		// Define the mapping of requirements to step types to match existing records in DB
		const requiredStepsMap = [
			{ field: 'Agreement_Required', value: 'Yes', stepName: 'Agreement', stepTitle: 'Sign Our Service Agreement', stepType: 'agreement' },
			{ field: 'Stripe_Required', value: 'Yes', stepName: 'Payment', stepTitle: 'Complete Your Payment', stepType: 'payment' },
			{ field: 'Intake_Meeting_Required', value: 'Yes', stepName: 'Intake Meeting', stepTitle: 'Book Your Intake Meeting', stepType: 'meeting' },
		];

		// Process each required step
		for (const step of requiredStepsMap) {
			if (zohoRecord[step.field] === step.value) {
				// Find the step in OnboardingSteps table by name using repository
				const onboardingStep = await this.onboardingRepository.findOnboardingStepByName(step.stepName);

				// Skip if the step is not found in the database
				if (!onboardingStep) {
					this.logger.warn(`OnboardingStep with name '${step.stepName}' not found in the database, skipping`);
					continue;
				}

				// Check if the client step already exists using repository
				const existingClientStep = await this.onboardingRepository.findClientStep(
					recordId,
					onboardingStep.id
				);

				// Create the step if it doesn't exist
				if (!existingClientStep) {
					await this.onboardingRepository.createClientStep(
						recordId,
						onboardingStep.id,
						false
					);
				}
			}
		}
	}

	/**
	 * Creates (or keeps) the due invoice once the customer has chosen a payment method.
	 * Card with a ConfirmationToken quotes the credit card surcharge. Card without a token (called when
	 * the card screen opens, so the invoice can be downloaded before card entry) keeps the open card
	 * invoice if there is one (it may already carry a surcharge from an earlier visit), otherwise it
	 * prepares a card invoice at the base amount; entering a credit card later replaces it.
	 * ACH and bank transfer are never surcharged and use the base amount.
	 */
	async prepareInvoice(dto: PrepareInvoiceDto): Promise<PreparedInvoice> {
		return this.withRecordLock(dto.recordId, () => this.prepareInvoiceLocked(dto));
	}

	private async prepareInvoiceLocked(dto: PrepareInvoiceDto): Promise<PreparedInvoice> {
		const { recordId, method, confirmationTokenId } = dto;

		const existing = await this.onboardingRepository.getStripePaymentRecord(recordId);
		OnboardingService.assertNotPaid(existing);

		if (method === 'card' && !confirmationTokenId) {
			// The frontend uses this result only for invoiceId (to offer the download), never for the amount;
			// the amount is quoted again once the card is entered.
			const baseQuote = await this.surchargeService.baseQuote(recordId);
			if (existing?.cardInvoiceId) {
				const cardInvoice = await this.stripeService.getInvoice(existing.cardInvoiceId);
				if (cardInvoice.status === 'open' && cardInvoice.metadata?.source === INVOICE_SOURCE_TAG) {
					const kept = await this.keptCardInvoiceQuote(recordId, cardInvoice, baseQuote, existing);
					if (kept) {
						// Left untouched: the final total is settled once the card is entered.
						return { quote: kept, invoiceId: cardInvoice.id };
					}
				}
			}
			const { invoice } = await this.ensureInvoice(recordId, existing, baseQuote, 'card');
			return { quote: baseQuote, invoiceId: invoice.id };
		}

		const quote = method === 'card'
			? await this.surchargeService.quote(recordId, confirmationTokenId, dto.yeeldTransactionId)
			: await this.surchargeService.baseQuote(recordId);

		const { invoice } = await this.ensureInvoice(recordId, existing, quote, method === 'card' ? 'card' : 'bank');
		return { quote, invoiceId: invoice.id };
	}

	/**
	 * Whether the open card invoice can still be offered before card entry, and the quote matching it.
	 * Kept when it is at the base total, or (client not bypassed) when its Engagement Setup Fee equals the
	 * current base fee, i.e. only a credit card surcharge was added on top. Otherwise null: the invoice
	 * is stale (bypass turned on, or the fee changed in Zoho) and gets replaced.
	 */
	private async keptCardInvoiceQuote(
		recordId: string,
		invoice: Stripe.Invoice,
		baseQuote: SurchargeQuote,
		existing: any,
	): Promise<SurchargeQuote | null> {
		if (invoice.amount_due === baseQuote.total) {
			return baseQuote;
		}
		const baseFee = invoice.lines?.data?.find((line) => line.description === OnboardingService.BASE_FEE_DESCRIPTION)?.amount;
		if (baseFee !== baseQuote.baseAmount || invoice.amount_due < baseFee) {
			return null;
		}
		const record = await this.onboardingRepository.findRecordById(recordId);
		if (isSurchargeBypassed(record)) {
			return null;
		}
		return {
			baseAmount: baseFee,
			surcharge: invoice.amount_due - baseFee,
			total: invoice.amount_due,
			surchargeRate: existing?.surchargePercentage ?? null,
			yeeldTransactionId: invoice.metadata?.yeeldTransactionId ?? null,
			paymentMethodType: 'card',
		};
	}

	/** Description of the base fee line on invoices created by StripeService.createSurchargedInvoice. */
	private static readonly BASE_FEE_DESCRIPTION = 'Engagement Setup Fee';

	/**
	 * Pays the onboarding fee with a ConfirmationToken from the deferred Payment Element.
	 * Recalculates the surcharge (it must match what the customer was shown), makes sure the due
	 * invoice matches that total (ensureInvoice), pays it with our own PaymentIntent and confirms it.
	 */
	async pay(dto: PayDto): Promise<{ clientSecret: string; status: string }> {
		return this.withRecordLock(dto.recordId, () => this.payLocked(dto));
	}

	private async payLocked(dto: PayDto): Promise<{ clientSecret: string; status: string }> {
		const { recordId, confirmationTokenId, returnUrl } = dto;
		const existing = await this.onboardingRepository.getStripePaymentRecord(recordId);
		OnboardingService.assertNotPaid(existing);

		const quote = await this.surchargeService.quote(recordId, confirmationTokenId, dto.yeeldTransactionId);
		if (quote.surcharge !== dto.expectedSurcharge) {
			throw new ConflictException('The payment amount changed. Please review the total and try again.');
		}

		// Pays the due invoice prepared for this method (or creates it now if the total changed).
		const slot: InvoiceSlot = quote.paymentMethodType === 'card' ? 'card' : 'bank';
		const { invoice, paymentIntent: reusable } = await this.ensureInvoice(recordId, existing, quote, slot);
		let paymentIntentId = reusable?.id;

		if (!paymentIntentId) {
			const paymentIntent = await this.stripeService.createPaymentIntent(invoice, recordId, quote.yeeldTransactionId, quote.surcharge);
			paymentIntentId = paymentIntent.id;

			// Stored before confirming so the webhook can find the row by client_secret.
			await this.onboardingRepository.storeStripePayment({
				zohoRecordId: recordId,
				clientSecret: paymentIntent.client_secret,
				invoiceId: invoice.id,
				paymentId: paymentIntent.id,
				paymentStatus: paymentIntent.status,
				errorMessage: null,
			});
		}

		try {
			const confirmed = await this.stripeService.confirmPaymentIntent(paymentIntentId, confirmationTokenId, returnUrl, quote.surcharge > 0);
			this.logger.log(`Payment ${confirmed.id} for record ${recordId}: ${confirmed.status}`);
			if (confirmed.status === 'succeeded') {
				// Our PaymentIntent is attached only once it has succeeded (Stripe's surcharge field is not available
				// on invoice payments). The webhook attaches it too, for payments that succeed later (ACH, 3DS).
				await this.stripeService.attachPaidPaymentIntent(invoice.id, confirmed.id);
			}
			// Persist right away so a reload or a second /pay sees the real state even before the webhook arrives.
			await this.onboardingRepository.storeStripePayment({ zohoRecordId: recordId, paymentStatus: confirmed.status, errorMessage: null });
			if (['succeeded', 'processing'].includes(confirmed.status)) {
				// The invoice kept for the other method is no longer needed once this one is being paid.
				await this.stripeService.voidUnusedInvoices(await this.onboardingRepository.getStripePaymentRecord(recordId), invoice.id);
			}
			return { clientSecret: confirmed.client_secret, status: confirmed.status };
		} catch (error) {
			if (error?.type === 'StripeCardError') {
				throw new BadRequestException(error.message);
			}
			throw error;
		}
	}

	/**
	 * Zoho Zip_Code as a string. A numeric Zoho field drops leading zeros (02134 -> 2134),
	 * so all-digit values shorter than 5 are padded back to 5 digits.
	 */
	private static normalizeZipCode(value: unknown): string | null {
		if (value === undefined || value === null) {
			return null;
		}
		const zip = String(value).trim();
		if (!zip) {
			return null;
		}
		return /^\d{1,4}$/.test(zip) ? zip.padStart(5, '0') : zip;
	}

	private readonly recordLocks = new Map<string, Promise<unknown>>();

	/**
	 * Runs prepare-invoice / pay for one record one at a time, so two requests (double click, two tabs)
	 * cannot both void the current invoice and each create a new one. In-process only: with several
	 * backend instances a DB-level lock would be needed.
	 */
	private async withRecordLock<T>(recordId: string, task: () => Promise<T>): Promise<T> {
		const previous = this.recordLocks.get(recordId) ?? Promise.resolve();
		const run = previous.then(task);
		const tail = run.catch(() => undefined);
		this.recordLocks.set(recordId, tail);
		try {
			return await run;
		} finally {
			if (this.recordLocks.get(recordId) === tail) {
				this.recordLocks.delete(recordId);
			}
		}
	}

	private static assertNotPaid(existing: any): void {
		if (existing && OnboardingService.BLOCKING_PAYMENT_STATUSES.includes(existing.paymentStatus)) {
			throw new BadRequestException(OnboardingService.ALREADY_PAID_MESSAGE);
		}
	}

	/**
	 * Makes sure the record has an open invoice for quote.total and makes it the active one (`invoiceId`,
	 * the invoice pay and the webhook use).
	 * Each method keeps its own invoice: `cardInvoiceId` for card, `bankInvoiceId` for ACH and bank transfer.
	 * Switching method does not void the other method's invoice, so going back to card offers the same card
	 * invoice again (same number), also after a reload. A tagged open invoice for the same total is reused,
	 * so a debit card and ACH share one. This method's previous invoice is voided only when its total changed
	 * (e.g. credit card -> debit card); the other method's invoice is voided once a payment goes through
	 * (StripeService.voidUnusedInvoices).
	 * Returns the invoice and our PaymentIntent on it when that PaymentIntent can still be confirmed.
	 */
	private async ensureInvoice(
		recordId: string,
		existing: any,
		quote: SurchargeQuote,
		slot: InvoiceSlot,
	): Promise<{ invoice: Stripe.Invoice; paymentIntent: Stripe.PaymentIntent | null }> {
		const surchargeAmount = quote.surcharge / 100;
		const slotField = slot === 'card' ? 'cardInvoiceId' : 'bankInvoiceId';
		const otherField = slot === 'card' ? 'bankInvoiceId' : 'cardInvoiceId';

		const paymentIntent = existing?.paymentId ? await this.stripeService.retrievePaymentIntent(existing.paymentId) : null;
		if (paymentIntent && ['processing', 'succeeded'].includes(paymentIntent.status)) {
			throw new BadRequestException(OnboardingService.ALREADY_PAID_MESSAGE);
		}

		// In order of preference: this method's invoice, the other method's (same total, e.g. debit card and ACH),
		// then the active invoice of a row from before per-method invoices.
		const candidateIds: string[] = [...new Set<string>([existing?.[slotField], existing?.[otherField], existing?.invoiceId].filter(Boolean))];
		const openInvoiceIds: string[] = [];
		let invoice: Stripe.Invoice | null = null;
		for (const id of candidateIds) {
			const candidate = await this.stripeService.getInvoice(id);
			if (candidate.status === 'paid') {
				throw new BadRequestException(OnboardingService.ALREADY_PAID_MESSAGE);
			}
			if (candidate.status !== 'open') {
				continue;
			}
			openInvoiceIds.push(id);
			if (!invoice && candidate.metadata?.source === INVOICE_SOURCE_TAG && candidate.amount_due === quote.total) {
				invoice = candidate;
			}
		}

		// Only PaymentIntents we created (metadata.invoiceId) can be reused or cancelled. An invoice-owned
		// PaymentIntent from the old flow cannot be cancelled directly; voiding its invoice cancels it.
		const ourPaymentIntent = paymentIntent?.metadata?.invoiceId
			&& OnboardingService.REUSABLE_PAYMENT_INTENT_STATUSES.includes(paymentIntent.status)
			? paymentIntent
			: null;
		const reusable = invoice && ourPaymentIntent?.metadata.invoiceId === invoice.id ? ourPaymentIntent : null;
		if (ourPaymentIntent && !reusable) {
			// A new PaymentIntent is created for the active invoice at pay time; the unused one is cancelled
			// even when its invoice is kept for the other method.
			await this.stripeService.cancelPaymentIntent(ourPaymentIntent.id);
		}

		// Kept: the invoice used now and the other method's invoice. Anything else open is replaced.
		const keep = new Set([invoice?.id, existing?.[otherField]].filter(Boolean));
		for (const id of openInvoiceIds.filter((openId) => !keep.has(openId))) {
			await this.stripeService.voidUnpaidInvoice(id);
			this.logger.log(`Voided invoice ${id} for record ${recordId}: total changed or not from this flow`);
		}

		let customerId: string | undefined;
		if (!invoice) {
			const record = await this.onboardingRepository.findRecordById(recordId);
			customerId = record.stripeCustomerId;
			invoice = await this.stripeService.createSurchargedInvoice(
				recordId, customerId, quote.baseAmount, quote.surcharge, quote.surchargeRate, quote.yeeldTransactionId,
				!isSurchargeBypassed(record),
			);
			this.logger.log(`Created due invoice ${invoice.id} for record ${recordId} (total ${quote.total})`);
		}

		await this.onboardingRepository.storeStripePayment({
			zohoRecordId: recordId,
			...(customerId !== undefined ? { customerId } : {}),
			invoiceId: invoice.id,
			[slotField]: invoice.id,
			hostedInvoiceUrl: invoice.hosted_invoice_url ?? null,
			yeeldTransactionId: quote.yeeldTransactionId,
			surchargeAmount,
			surchargePercentage: quote.surchargeRate,
			...(reusable ? {} : { clientSecret: null, paymentId: null, paymentStatus: null, errorMessage: null }),
		});
		return { invoice, paymentIntent: reusable };
	}

	private static readonly ALREADY_PAID_MESSAGE = 'A payment for this onboarding is already in progress or completed.';
	private static readonly BLOCKING_PAYMENT_STATUSES = ['succeeded', 'processing', 'requires_action'];
	private static readonly REUSABLE_PAYMENT_INTENT_STATUSES = ['requires_payment_method', 'requires_confirmation', 'requires_action'];


	/**
	 * Get all onboarding steps with their completion status for a specific record
	 * @param recordId - The Zoho record ID
	 * @return {Promise<any[]>} - The onboarding steps with completion status
	 * @throws {Error} - If there is an error during the fetch operation
	 */
	async getOnboardingSteps(recordId?: string): Promise<any[]> {
		if (recordId) {
			// Return steps with completion status if recordId is provided
			return this.onboardingRepository.findOnboardingStepsWithStatus(recordId);
		}

		// Return all steps without completion status if no recordId is provided
		return this.onboardingRepository.findOnboardingSteps();
	}

	/**
	 * Mark a specific step as completed for a client
	 * @param recordId - The Zoho record ID
	 * @param stepId - The ID of the onboarding step
	 * @return {Promise<any>} - The updated client step
	 * @throws {Error} - If there is an error during the completion operation
	 */
	async completeStep(recordId: string, stepId: number): Promise<any> {
		this.logger.log(`Marking step ${stepId} as complete for record: ${recordId}`);

		try {
			// Check if the step exists
			const steps = await this.onboardingRepository.findOnboardingSteps();
			const stepExists = steps.some(step => step.id === stepId);

			if (!stepExists) {
				throw new Error(`Step with ID ${stepId} does not exist`);
			}

			// Update step completion status
			const updatedClientStep = await this.onboardingRepository.updateStepCompletionStatus(recordId, stepId);

			if (stepId === 1) {
				await this.zohoUpdateService.updatePandaDocURL(recordId);
			}

			if (stepId === 2) {
				// await this.zohoUpdateService.updateStripePayment(recordId);
			}

			if (stepId === 3) {
				await this.zohoUpdateService.updateCalendly(recordId);
			}

			if (!updatedClientStep) {
				throw new Error(`Step with ID ${stepId} not found for client with Zoho record ID ${recordId}`);
			}

			this.logger.log(`Successfully marked step ${stepId} as complete for record: ${recordId}`);
			return updatedClientStep;
		} catch (error) {
			this.logger.error(`Failed to mark step ${stepId} as complete for record ${recordId}: ${error.message}`);
			throw error;
		}
	}

	/**
	 * Get both record data and onboarding steps in a single operation
	 * @param recordId - The Zoho record ID
	 * @return {Promise<{ record: Record<string, any>, steps: any[], pandadoc_session_id: string }>} - The record data and onboarding steps
	 * @throws {Error} - If there is an error during the fetch operation
	 */
	/**
	 * Only the record fields the payment page uses (frontend/src/hooks/useOnboarding.ts). Internal Zoho
	 * fields (Stripe customer, deal/contact/company IDs, Added_Time, Bypass_CC_Surcharge, ...) are not
	 * sent to the browser. Add a field here only when the frontend reads it.
	 */
	static readonly PUBLIC_RECORD_FIELDS = [
		'Customer_Email',
		'zipCode',
		'surchargeBypassed',
		'Deactivated_Link',
		'Company_Name',
		'Amount',
		'Calendly_Booking_URL',
		'Agreement_Required',
		'PandaDoc_ID',
		'Custom_Pandadoc_URL',
		'Stripe_Required',
	] as const;

	static toPublicRecord(record: Record<string, any>): Record<string, any> {
		const publicRecord: Record<string, any> = {};
		for (const field of OnboardingService.PUBLIC_RECORD_FIELDS) {
			if (field in record) publicRecord[field] = record[field];
		}
		return publicRecord;
	}

	async getRecordWithSteps(recordId: string): Promise<{ record: Record<string, any>, steps: any[], pandadoc_session_id: string }> {
		this.logger.log(`Fetching record data and steps for record: ${recordId}`);

		try {
			const record = await this.getRecordById(recordId);

			// Deactivated link: frontend shows the expired screen, so skip PandaDoc/Stripe calls
			if (record.Deactivated_Link === 'true') {
				this.logger.log(`Record ${recordId} has a deactivated link, skipping further processing`);
				return { record: OnboardingService.toPublicRecord(record), steps: [], pandadoc_session_id: null };
			}

			let pandadoc_session_id = null;
			if ((record.Agreement_Required === 'Yes') && (record.PandaDoc_ID)) {
				pandadoc_session_id = await this.pandaDocService.getSigningLink(record.PandaDoc_ID);
			}

			const dbRecord = await this.onboardingRepository.findRecordById(recordId);
			if (!dbRecord) {
				throw new Error(`Record with ID ${recordId} not found in the database`);
			}

			if ((dbRecord.agreementRequired === 'Yes') && (dbRecord.pandaDocId)) {
				if (dbRecord.pandadocAgreementCompleted !== "Yes") {
					const response = await this.pandaDocService.isDocumentSigned(record.PandaDoc_ID);
					if (response) {
						await this.zohoUpdateService.updatePandaDocURL(recordId);
						await this.completeStep(recordId, 1);
					}
				}
			}

			if (dbRecord.stripeRequired === "Yes") {
				if (dbRecord.stripePaymentCompleted !== "Yes") {
					const response = await this.onboardingRepository.getStripePaymentRecord(recordId);
					if (response && response.paymentStatus === "succeeded") {
						await this.zohoUpdateService.updateStripePayment(recordId);
						await this.completeStep(recordId, 2);
					}
				}
			}

			const steps = await this.getOnboardingSteps(recordId);

			return { record: OnboardingService.toPublicRecord(record), steps, pandadoc_session_id };
		} catch (error) {
			this.logger.error(`Failed to fetch record with steps for ${recordId}: ${error.message}`);
			throw error;
		}
	}

	async downloadInvoice(recordId: string): Promise<string> {
		this.logger.log(`Downloading invoice for record: ${recordId}`);

		try {
			const stripePaymentRecord = await this.onboardingRepository.getStripePaymentRecord(recordId);
			if (!stripePaymentRecord?.invoiceId) {
				throw new NotFoundException('No receipt is available yet.');
			}
			// The hosted invoice page also takes payments, so its link is handed out only once the invoice
			// is paid; customers pay through our own payment page only.
			const invoice = await this.stripeService.getInvoice(stripePaymentRecord.invoiceId);
			if (invoice.status !== 'paid') {
				throw new NotFoundException('Your receipt will be available once the payment has completed.');
			}
			return invoice.hosted_invoice_url;
		} catch (error) {
			this.logger.error(`Failed to download invoice for record ${recordId}: ${error.message}`);
			throw error;
		}
	}

	/**
	 * PDF link of the due invoice: the one kept for `method` (card, or ACH/bank transfer), or the active
	 * invoice when no method is given.
	 */
	async downloadDueInvoice(recordId: string, method?: PaymentMethodChoice): Promise<string> {
		this.logger.log(`Downloading due invoice for record: ${recordId}${method ? ` (${method})` : ''}`);

		try {
			const stripePaymentRecord = await this.onboardingRepository.getStripePaymentRecord(recordId);
			const invoiceId = OnboardingService.dueInvoiceId(stripePaymentRecord, method);

			if (!invoiceId) {
				// The due invoice is created once the customer picks a payment method (prepare-invoice).
				throw new NotFoundException('Choose a payment method to get your invoice.');
			}

			const invoice = await this.stripeService.getInvoice(invoiceId);
			if (!invoice) {
				throw new Error(`No Stripe payment record found for record ID ${recordId}`);
			}
			// A voided invoice (method switched, or voided in the Dashboard) is never handed out;
			// choosing a payment method again prepares a new one.
			if (invoice.status === 'void') {
				throw new NotFoundException('Choose a payment method to get your invoice.');
			}
			return invoice.invoice_pdf || '';
		} catch (error) {
			this.logger.error(`Failed to download due invoice for record ${recordId}: ${error.message}`);
			throw error;
		}
	}

	/**
	 * Which methods already have a due invoice to download (open, not voided), so the payment page can
	 * offer the kept card invoice again after the customer switched method or reloaded.
	 */
	async getDueInvoices(recordId: string): Promise<{ card: boolean; bank: boolean }> {
		const record = await this.onboardingRepository.getStripePaymentRecord(recordId);
		const isOpen = async (invoiceId: string | null | undefined) =>
			invoiceId ? (await this.stripeService.getInvoice(invoiceId)).status === 'open' : false;
		const [card, bank] = await Promise.all([isOpen(record?.cardInvoiceId), isOpen(record?.bankInvoiceId)]);
		return { card, bank };
	}

	private static dueInvoiceId(record: any, method?: PaymentMethodChoice): string | null {
		if (!record) {
			return null;
		}
		if (!method) {
			return record.invoiceId ?? null;
		}
		return (method === 'card' ? record.cardInvoiceId : record.bankInvoiceId) ?? null;
	}

	async checkPaymentStatus(recordId: string): Promise<{ status: string, isMicrodeposits: boolean }> {
		this.logger.log(`Checking payment status for recordId: ${recordId}`);

		try {
			const paymentRecord = await this.onboardingRepository.getStripePaymentRecord(recordId);

			if (!paymentRecord) {
				// No payment yet: the row is created only when the customer clicks Pay.
				return { status: null, isMicrodeposits: false };
			}

			let isMicrodeposits = false;
			if (paymentRecord.paymentId) {
				const paymentIntent = await this.stripeService.retrievePaymentIntent(paymentRecord.paymentId);
				if (paymentIntent && paymentIntent.next_action?.type === 'verify_with_microdeposits') {
					isMicrodeposits = true;
				}
			}

			return {
				status: paymentRecord.paymentStatus,
				isMicrodeposits: isMicrodeposits
			};
		} catch (error) {
			this.logger.error(`Failed to check payment status for recordId ${recordId}: ${error.message}`);
			throw error;
		}
	}

	async sendSlackMessage(slackMessageDto: SendSlackMessageDto): Promise<void> {
		try {
			if (slackMessageDto.message && !slackMessageDto.errorMessage) {
				await this.slackService.sendMessage(slackMessageDto.message);
				this.logger.log('Simple Slack message sent successfully');
			} else if (slackMessageDto.errorMessage || slackMessageDto.errorType) {
				const errorInfo: ErrorInfo = {
					errorMessage: slackMessageDto.errorMessage || 'Frontend Error',
					statusCode: this.getStatusCodeFromErrorType(slackMessageDto.errorType),
					endpoint: slackMessageDto.page || 'Frontend',
					method: slackMessageDto.userAction || 'USER_ACTION',
					stackTrace: slackMessageDto.errorStack,
					timestamp: new Date().toISOString(),
					recordId: slackMessageDto.recordId,
				};

				await this.slackService.sendFrontendErrorAlert(errorInfo, {
					component: slackMessageDto.component,
					page: slackMessageDto.page,
					userAction: slackMessageDto.userAction,
					browserInfo: slackMessageDto.browserInfo,
					errorType: slackMessageDto.errorType,
					severity: slackMessageDto.severity,
					additionalContext: slackMessageDto.additionalContext,
				});

				this.logger.log('Frontend error alert sent to Slack successfully');
			} else {
				await this.slackService.sendMessage('Empty notification from frontend');
				this.logger.log('Fallback Slack message sent successfully');
			}
		} catch (error) {
			this.logger.error(`Failed to send Slack message: ${error.message}`);
			throw error;
		}
	}

	private getStatusCodeFromErrorType(errorType?: string): number {
		switch (errorType) {
			case 'javascript':
				return 500;
			case 'api':
				return 502;
			case 'network':
				return 503;
			case 'validation':
				return 400;
			case 'general':
			default:
				return 500;
		}
	}
}

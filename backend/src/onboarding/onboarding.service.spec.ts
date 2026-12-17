import { BadRequestException } from '@nestjs/common';
import { OnboardingService } from './onboarding.service';
import { INVOICE_SOURCE_TAG } from '../services/stripe.service';

describe('OnboardingService.prepareInvoice', () => {
	const recordId = 'rec_1';
	const newLink = '14-Dec-2026 00:27:12';

	// Base amount $100.00 and no surcharge; card with a ConfirmationToken gets a $3.00 surcharge.
	const baseQuote = { baseAmount: 10000, surcharge: 0, total: 10000, surchargeRate: null, yeeldTransactionId: null, paymentMethodType: null };
	const cardQuote = { baseAmount: 10000, surcharge: 300, total: 10300, surchargeRate: 3, yeeldTransactionId: 'yt_1', paymentMethodType: 'card' };

	const baseFeeLine = (amount = 10000) => ({ description: 'Engagement Setup Fee', amount });

	const openTaggedInvoice = (id: string, amountDue = 10000, lines: any[] = [baseFeeLine()], metadata: Record<string, string> = {}) => ({
		id,
		status: 'open',
		amount_due: amountDue,
		lines: { data: lines },
		metadata: { source: INVOICE_SOURCE_TAG, ...metadata },
		hosted_invoice_url: `https://invoice.test/${id}`,
	});

	const build = ({ existing = null, invoices = {}, record = { stripeCustomerId: 'cus_1', bypassCcSurcharge: 'No', zohoAddedTime: newLink } }: {
		existing?: any;
		invoices?: Record<string, any>;
		record?: any;
	} = {}) => {
		const onboardingRepository = {
			getStripePaymentRecord: jest.fn().mockResolvedValue(existing),
			findRecordById: jest.fn().mockResolvedValue(record),
			storeStripePayment: jest.fn().mockResolvedValue(undefined),
		};
		const stripeService = {
			getInvoice: jest.fn(async (id: string) => {
				if (!(id in invoices)) {
					throw new Error(`unexpected getInvoice(${id})`);
				}
				return invoices[id];
			}),
			createSurchargedInvoice: jest.fn().mockResolvedValue({ id: 'in_new', status: 'open', amount_due: 10000, hosted_invoice_url: 'https://invoice.test/in_new' }),
			retrievePaymentIntent: jest.fn(),
			cancelPaymentIntent: jest.fn().mockResolvedValue(undefined),
			voidUnpaidInvoice: jest.fn().mockResolvedValue(undefined),
		};
		const surchargeService = {
			baseQuote: jest.fn().mockResolvedValue(baseQuote),
			quote: jest.fn().mockResolvedValue(cardQuote),
		};
		const service = new OnboardingService(
			{} as any,
			onboardingRepository as any,
			stripeService as any,
			{} as any,
			{} as any,
			{} as any,
			surchargeService as any,
		);
		return { service, onboardingRepository, stripeService, surchargeService };
	};

	describe('card without a ConfirmationToken', () => {
		it('creates a card invoice at the base amount when the record has none yet', async () => {
			const { service, surchargeService, stripeService, onboardingRepository } = build();

			const result = await service.prepareInvoice({ recordId, method: 'card' });

			expect(surchargeService.baseQuote).toHaveBeenCalledWith(recordId);
			expect(surchargeService.quote).not.toHaveBeenCalled();
			expect(stripeService.createSurchargedInvoice).toHaveBeenCalledWith(
				recordId, 'cus_1', 10000, 0, null, null, true,
			);
			expect(onboardingRepository.storeStripePayment).toHaveBeenCalledWith(
				expect.objectContaining({ zohoRecordId: recordId, invoiceId: 'in_new', cardInvoiceId: 'in_new' }),
			);
			expect(result).toEqual({ quote: baseQuote, invoiceId: 'in_new' });
		});

		it('keeps the open card invoice tagged onboarding-surcharge without creating or voiding anything', async () => {
			const existing = { zohoRecordId: recordId, cardInvoiceId: 'in_card', invoiceId: 'in_card', paymentStatus: null, surchargePercentage: 3 };
			const { service, surchargeService, stripeService, onboardingRepository } = build({
				existing,
				invoices: { in_card: openTaggedInvoice('in_card', 10300, [baseFeeLine(10000)], { yeeldTransactionId: 'yt_1' }) },
			});

			const result = await service.prepareInvoice({ recordId, method: 'card' });

			expect(stripeService.getInvoice).toHaveBeenCalledWith('in_card');
			expect(stripeService.createSurchargedInvoice).not.toHaveBeenCalled();
			expect(stripeService.voidUnpaidInvoice).not.toHaveBeenCalled();
			expect(onboardingRepository.storeStripePayment).not.toHaveBeenCalled();
			expect(surchargeService.quote).not.toHaveBeenCalled();
			expect(result.invoiceId).toBe('in_card');
		});

		it('keeps an open tagged invoice at exactly the base total even with no lines', async () => {
			const existing = { zohoRecordId: recordId, cardInvoiceId: 'in_card', invoiceId: 'in_card', paymentStatus: null };
			const { service, stripeService } = build({
				existing,
				invoices: { in_card: openTaggedInvoice('in_card', 10000, []) },
			});

			const result = await service.prepareInvoice({ recordId, method: 'card' });

			expect(stripeService.createSurchargedInvoice).not.toHaveBeenCalled();
			expect(stripeService.voidUnpaidInvoice).not.toHaveBeenCalled();
			expect(result).toEqual({ quote: baseQuote, invoiceId: 'in_card' });
		});

		it('returns the quote matching a kept surcharged invoice (fee, surcharge, total, rate, yeeld id)', async () => {
			const existing = { zohoRecordId: recordId, cardInvoiceId: 'in_card', invoiceId: 'in_card', paymentStatus: null, surchargePercentage: 3 };
			const { service } = build({
				existing,
				invoices: { in_card: openTaggedInvoice('in_card', 10300, [baseFeeLine(10000)], { yeeldTransactionId: 'yt_1' }) },
			});

			const result = await service.prepareInvoice({ recordId, method: 'card' });

			expect(result).toEqual({
				quote: { baseAmount: 10000, surcharge: 300, total: 10300, surchargeRate: 3, yeeldTransactionId: 'yt_1', paymentMethodType: 'card' },
				invoiceId: 'in_card',
			});
		});

		it('replaces a surcharged card invoice when the client is now bypassed', async () => {
			const existing = { zohoRecordId: recordId, cardInvoiceId: 'in_card', invoiceId: 'in_card', paymentStatus: null };
			const { service, stripeService } = build({
				existing,
				invoices: { in_card: openTaggedInvoice('in_card', 10300, [baseFeeLine(10000)]) },
				record: { stripeCustomerId: 'cus_1', bypassCcSurcharge: 'Yes', zohoAddedTime: newLink },
			});

			const result = await service.prepareInvoice({ recordId, method: 'card' });

			expect(stripeService.voidUnpaidInvoice).toHaveBeenCalledWith('in_card');
			expect(stripeService.createSurchargedInvoice).toHaveBeenCalledWith(
				recordId, 'cus_1', 10000, 0, null, null, false,
			);
			expect(result).toEqual({ quote: baseQuote, invoiceId: 'in_new' });
		});

		it('replaces the open card invoice when the base fee changed in Zoho', async () => {
			const existing = { zohoRecordId: recordId, cardInvoiceId: 'in_card', invoiceId: 'in_card', paymentStatus: null };
			const { service, stripeService } = build({
				existing,
				invoices: { in_card: openTaggedInvoice('in_card', 9300, [baseFeeLine(9000)]) },
			});

			const result = await service.prepareInvoice({ recordId, method: 'card' });

			expect(stripeService.voidUnpaidInvoice).toHaveBeenCalledWith('in_card');
			expect(stripeService.createSurchargedInvoice).toHaveBeenCalledWith(
				recordId, 'cus_1', 10000, 0, null, null, true,
			);
			expect(result).toEqual({ quote: baseQuote, invoiceId: 'in_new' });
		});

		it('replaces an open card invoice that is not tagged onboarding-surcharge', async () => {
			const existing = { zohoRecordId: recordId, cardInvoiceId: 'in_legacy', invoiceId: 'in_legacy', paymentStatus: null };
			const legacyInvoice = { id: 'in_legacy', status: 'open', amount_due: 10000, metadata: {} };
			const { service, stripeService } = build({ existing, invoices: { in_legacy: legacyInvoice } });

			const result = await service.prepareInvoice({ recordId, method: 'card' });

			expect(stripeService.voidUnpaidInvoice).toHaveBeenCalledWith('in_legacy');
			expect(stripeService.createSurchargedInvoice).toHaveBeenCalledWith(
				recordId, 'cus_1', 10000, 0, null, null, true,
			);
			expect(result.invoiceId).toBe('in_new');
		});

		it('creates a new card invoice when the stored card invoice is no longer open', async () => {
			const existing = { zohoRecordId: recordId, cardInvoiceId: 'in_void', invoiceId: 'in_void', paymentStatus: null };
			const voidInvoice = { id: 'in_void', status: 'void', amount_due: 10000, metadata: { source: INVOICE_SOURCE_TAG } };
			const { service, stripeService } = build({ existing, invoices: { in_void: voidInvoice } });

			const result = await service.prepareInvoice({ recordId, method: 'card' });

			expect(stripeService.voidUnpaidInvoice).not.toHaveBeenCalled();
			expect(stripeService.createSurchargedInvoice).toHaveBeenCalled();
			expect(result.invoiceId).toBe('in_new');
		});

		it('does not create a new invoice when the stored card invoice is already paid', async () => {
			const existing = { zohoRecordId: recordId, cardInvoiceId: 'in_paid', invoiceId: 'in_paid', paymentStatus: null };
			const paidInvoice = { id: 'in_paid', status: 'paid', amount_due: 10000, metadata: { source: INVOICE_SOURCE_TAG } };
			const { service, stripeService } = build({ existing, invoices: { in_paid: paidInvoice } });

			await expect(service.prepareInvoice({ recordId, method: 'card' })).rejects.toThrow(BadRequestException);
			expect(stripeService.createSurchargedInvoice).not.toHaveBeenCalled();
		});

		it('throws and calls nothing on Stripe when a payment is already succeeded or processing', async () => {
			for (const paymentStatus of ['succeeded', 'processing']) {
				const existing = { zohoRecordId: recordId, cardInvoiceId: 'in_card', invoiceId: 'in_card', paymentStatus };
				const { service, surchargeService, stripeService, onboardingRepository } = build({ existing });

				await expect(service.prepareInvoice({ recordId, method: 'card' })).rejects.toThrow(BadRequestException);
				expect(surchargeService.baseQuote).not.toHaveBeenCalled();
				expect(stripeService.getInvoice).not.toHaveBeenCalled();
				expect(stripeService.createSurchargedInvoice).not.toHaveBeenCalled();
				expect(onboardingRepository.storeStripePayment).not.toHaveBeenCalled();
			}
		});

		it('passes bypass=false to the invoice when the surcharge is bypassed for the record', async () => {
			const { service, stripeService } = build({
				record: { stripeCustomerId: 'cus_1', bypassCcSurcharge: 'Yes', zohoAddedTime: newLink },
			});

			await service.prepareInvoice({ recordId, method: 'card' });

			expect(stripeService.createSurchargedInvoice).toHaveBeenCalledWith(
				recordId, 'cus_1', 10000, 0, null, null, false,
			);
		});
	});

	describe('card with a ConfirmationToken', () => {
		it('quotes the credit card surcharge and creates the invoice with it', async () => {
			const { service, surchargeService, stripeService, onboardingRepository } = build();

			const result = await service.prepareInvoice({ recordId, method: 'card', confirmationTokenId: 'ctoken_1', yeeldTransactionId: 'yt_1' });

			expect(surchargeService.quote).toHaveBeenCalledWith(recordId, 'ctoken_1', 'yt_1');
			expect(surchargeService.baseQuote).not.toHaveBeenCalled();
			expect(stripeService.createSurchargedInvoice).toHaveBeenCalledWith(
				recordId, 'cus_1', 10000, 300, 3, 'yt_1', true,
			);
			expect(onboardingRepository.storeStripePayment).toHaveBeenCalledWith(
				expect.objectContaining({ cardInvoiceId: 'in_new', surchargeAmount: 3, surchargePercentage: 3, yeeldTransactionId: 'yt_1' }),
			);
			expect(result).toEqual({ quote: cardQuote, invoiceId: 'in_new' });
		});

		it('reuses the open tagged card invoice when its total matches the quoted total', async () => {
			const existing = { zohoRecordId: recordId, cardInvoiceId: 'in_card', invoiceId: 'in_card', paymentStatus: null };
			const { service, stripeService } = build({
				existing,
				invoices: { in_card: openTaggedInvoice('in_card', 10300) },
			});

			const result = await service.prepareInvoice({ recordId, method: 'card', confirmationTokenId: 'ctoken_1' });

			expect(stripeService.createSurchargedInvoice).not.toHaveBeenCalled();
			expect(stripeService.voidUnpaidInvoice).not.toHaveBeenCalled();
			expect(result.invoiceId).toBe('in_card');
		});

		it('replaces the open card invoice when the total changed (e.g. credit card surcharge now applies)', async () => {
			const existing = { zohoRecordId: recordId, cardInvoiceId: 'in_card', invoiceId: 'in_card', paymentStatus: null };
			const { service, stripeService } = build({
				existing,
				invoices: { in_card: openTaggedInvoice('in_card', 10000) },
			});

			const result = await service.prepareInvoice({ recordId, method: 'card', confirmationTokenId: 'ctoken_1' });

			expect(stripeService.voidUnpaidInvoice).toHaveBeenCalledWith('in_card');
			expect(stripeService.createSurchargedInvoice).toHaveBeenCalledWith(
				recordId, 'cus_1', 10000, 300, 3, 'yt_1', true,
			);
			expect(result.invoiceId).toBe('in_new');
		});
	});

	describe('ACH and bank transfer', () => {
		it('uses the base amount for us_bank_account and stores it as the bank invoice', async () => {
			const { service, surchargeService, stripeService, onboardingRepository } = build();

			const result = await service.prepareInvoice({ recordId, method: 'us_bank_account' });

			expect(surchargeService.baseQuote).toHaveBeenCalledWith(recordId);
			expect(surchargeService.quote).not.toHaveBeenCalled();
			expect(stripeService.createSurchargedInvoice).toHaveBeenCalledWith(
				recordId, 'cus_1', 10000, 0, null, null, true,
			);
			expect(onboardingRepository.storeStripePayment).toHaveBeenCalledWith(
				expect.objectContaining({ invoiceId: 'in_new', bankInvoiceId: 'in_new' }),
			);
			expect(result).toEqual({ quote: baseQuote, invoiceId: 'in_new' });
		});

		it('uses the base amount for customer_balance (bank transfer)', async () => {
			const { service, surchargeService, onboardingRepository } = build();

			await service.prepareInvoice({ recordId, method: 'customer_balance' });

			expect(surchargeService.baseQuote).toHaveBeenCalledWith(recordId);
			expect(surchargeService.quote).not.toHaveBeenCalled();
			expect(onboardingRepository.storeStripePayment).toHaveBeenCalledWith(
				expect.objectContaining({ bankInvoiceId: 'in_new' }),
			);
		});
	});
});

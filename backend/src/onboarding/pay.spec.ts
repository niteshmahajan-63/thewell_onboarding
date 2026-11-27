import { BadRequestException, ConflictException } from '@nestjs/common';
import { OnboardingService } from './onboarding.service';

describe('OnboardingService.pay', () => {
	let calls: string[];
	let repository: any;
	let stripeService: any;
	let surchargeService: any;
	let service: OnboardingService;

	const dto = {
		recordId: 'rec_1',
		confirmationTokenId: 'ctoken_1',
		yeeldTransactionId: 'txn_1',
		expectedSurcharge: 300,
		returnUrl: 'https://app.example/rec_1',
	};
	const quote = { baseAmount: 10000, surcharge: 300, total: 10300, surchargeRate: 3, yeeldTransactionId: 'txn_1' };
	const track = (name: string, value?: any) => jest.fn(async () => { calls.push(name); return value; });

	beforeEach(() => {
		calls = [];
		repository = {
			getStripePaymentRecord: jest.fn().mockResolvedValue(null),
			findRecordById: jest.fn().mockResolvedValue({ stripeCustomerId: 'cus_1', amount: '100' }),
			storeStripePayment: track('storeStripePayment'),
		};
		stripeService = {
			getInvoice: jest.fn(),
			retrievePaymentIntent: jest.fn(),
			voidUnpaidInvoice: track('voidUnpaidInvoice'),
			cancelPaymentIntent: track('cancelPaymentIntent'),
			createSurchargedInvoice: track('createSurchargedInvoice', { id: 'in_new', amount_due: 10300 }),
			createAttachedPaymentIntent: track('createAttachedPaymentIntent', { id: 'pi_new', client_secret: 'cs_new', status: 'requires_payment_method' }),
			confirmPaymentIntent: track('confirmPaymentIntent', { id: 'pi_new', client_secret: 'cs_new', status: 'succeeded' }),
		};
		surchargeService = { quote: jest.fn().mockResolvedValue(quote) };
		service = new OnboardingService(
			{} as any, repository, stripeService, {} as any, {} as any, {} as any, surchargeService,
		);
	});

	it('pay rejects when recalculated surcharge differs from expectedSurcharge', async () => {
		await expect(service.pay({ ...dto, expectedSurcharge: 0 })).rejects.toBeInstanceOf(ConflictException);
		expect(stripeService.createSurchargedInvoice).not.toHaveBeenCalled();
	});

	it.each(['succeeded', 'processing', 'requires_action'])('pay refuses when record already %s', async (paymentStatus) => {
		repository.getStripePaymentRecord.mockResolvedValue({ invoiceId: 'in_old', paymentStatus });

		await expect(service.pay(dto)).rejects.toBeInstanceOf(BadRequestException);
		expect(surchargeService.quote).not.toHaveBeenCalled();
		expect(stripeService.createSurchargedInvoice).not.toHaveBeenCalled();
	});

	it('pay reuses open invoice when total is unchanged', async () => {
		repository.getStripePaymentRecord.mockResolvedValue({ invoiceId: 'in_old', paymentId: 'pi_old', clientSecret: 'cs_old', paymentStatus: 'requires_payment_method' });
		stripeService.getInvoice.mockResolvedValue({ id: 'in_old', status: 'open', amount_due: 10300 });
		stripeService.retrievePaymentIntent.mockResolvedValue({ id: 'pi_old', status: 'requires_payment_method', metadata: { invoiceId: 'in_old' } });

		await service.pay(dto);

		expect(stripeService.confirmPaymentIntent).toHaveBeenCalledWith('pi_old', 'ctoken_1', dto.returnUrl);
		expect(stripeService.voidUnpaidInvoice).not.toHaveBeenCalled();
		expect(stripeService.createSurchargedInvoice).not.toHaveBeenCalled();
	});

	it('pay voids previous unpaid invoice when total changes', async () => {
		repository.getStripePaymentRecord.mockResolvedValue({ invoiceId: 'in_old', paymentId: 'pi_old', clientSecret: 'cs_old', paymentStatus: 'requires_payment_method' });
		stripeService.getInvoice.mockResolvedValue({ id: 'in_old', status: 'open', amount_due: 10000 });
		stripeService.retrievePaymentIntent.mockResolvedValue({ id: 'pi_old', status: 'requires_payment_method', metadata: { invoiceId: 'in_old' } });

		await service.pay(dto);

		expect(stripeService.cancelPaymentIntent).toHaveBeenCalledWith('pi_old');
		expect(stripeService.voidUnpaidInvoice).toHaveBeenCalledWith('in_old');
		expect(calls.indexOf('voidUnpaidInvoice')).toBeLessThan(calls.indexOf('createSurchargedInvoice'));
	});

	it('pay voids legacy invoice that has no PaymentIntent of ours', async () => {
		repository.getStripePaymentRecord.mockResolvedValue({ invoiceId: 'in_legacy', paymentId: null, clientSecret: 'cs_legacy', paymentStatus: null });
		stripeService.getInvoice.mockResolvedValue({ id: 'in_legacy', status: 'open', amount_due: 10300 });

		await service.pay(dto);

		expect(stripeService.cancelPaymentIntent).not.toHaveBeenCalled();
		expect(stripeService.voidUnpaidInvoice).toHaveBeenCalledWith('in_legacy');
		expect(stripeService.createSurchargedInvoice).toHaveBeenCalled();
	});

	it('pay persists the confirmed status on the row', async () => {
		await service.pay(dto);

		expect(calls[calls.length - 1]).toBe('storeStripePayment');
		expect(repository.storeStripePayment).toHaveBeenLastCalledWith({ zohoRecordId: 'rec_1', paymentStatus: 'succeeded', errorMessage: null });
	});

	it('pay refuses when the existing invoice is already paid', async () => {
		repository.getStripePaymentRecord.mockResolvedValue({ invoiceId: 'in_old', paymentId: 'pi_old', paymentStatus: 'requires_payment_method' });
		stripeService.getInvoice.mockResolvedValue({ id: 'in_old', status: 'paid', amount_due: 10300 });

		await expect(service.pay(dto)).rejects.toBeInstanceOf(BadRequestException);
		expect(stripeService.createSurchargedInvoice).not.toHaveBeenCalled();
	});

	it.each(['processing', 'succeeded'])('pay refuses when the existing PaymentIntent is %s', async (status) => {
		repository.getStripePaymentRecord.mockResolvedValue({ invoiceId: 'in_old', paymentId: 'pi_old', paymentStatus: 'requires_payment_method' });
		stripeService.getInvoice.mockResolvedValue({ id: 'in_old', status: 'open', amount_due: 10000 });
		stripeService.retrievePaymentIntent.mockResolvedValue({ id: 'pi_old', status, metadata: { invoiceId: 'in_old' } });

		await expect(service.pay(dto)).rejects.toBeInstanceOf(BadRequestException);
		expect(stripeService.voidUnpaidInvoice).not.toHaveBeenCalled();
		expect(stripeService.createSurchargedInvoice).not.toHaveBeenCalled();
	});

	it('pay voids a legacy invoice without cancelling its invoice-owned PaymentIntent', async () => {
		repository.getStripePaymentRecord.mockResolvedValue({ invoiceId: 'in_legacy', paymentId: 'pi_inv', paymentStatus: 'failed' });
		stripeService.getInvoice.mockResolvedValue({ id: 'in_legacy', status: 'open', amount_due: 10300 });
		stripeService.retrievePaymentIntent.mockResolvedValue({ id: 'pi_inv', status: 'requires_payment_method', metadata: {} });

		await service.pay(dto);

		expect(stripeService.cancelPaymentIntent).not.toHaveBeenCalled();
		expect(stripeService.confirmPaymentIntent).not.toHaveBeenCalledWith('pi_inv', expect.anything(), expect.anything());
		expect(stripeService.voidUnpaidInvoice).toHaveBeenCalledWith('in_legacy');
		expect(stripeService.createSurchargedInvoice).toHaveBeenCalled();
	});

	it('creates invoice with surcharge for the record customer', async () => {
		await service.pay(dto);

		expect(stripeService.createSurchargedInvoice).toHaveBeenCalledWith('rec_1', 'cus_1', 10000, 300, 3, 'txn_1');
		expect(stripeService.createAttachedPaymentIntent).toHaveBeenCalledWith({ id: 'in_new', amount_due: 10300 }, 'rec_1', 'txn_1');
	});

	it('stores payment row before confirming', async () => {
		await service.pay(dto);

		expect(calls.slice(0, 4)).toEqual(['createSurchargedInvoice', 'createAttachedPaymentIntent', 'storeStripePayment', 'confirmPaymentIntent']);
		expect(repository.storeStripePayment).toHaveBeenCalledWith(expect.objectContaining({
			zohoRecordId: 'rec_1',
			clientSecret: 'cs_new',
			customerId: 'cus_1',
			invoiceId: 'in_new',
			paymentId: 'pi_new',
			yeeldTransactionId: 'txn_1',
			surchargeAmount: 3,
		}));
	});

	it('returns clientSecret and status', async () => {
		stripeService.confirmPaymentIntent = track('confirmPaymentIntent', { id: 'pi_new', client_secret: 'cs', status: 'requires_action' });

		await expect(service.pay(dto)).resolves.toEqual({ clientSecret: 'cs', status: 'requires_action' });
	});

	it('turns a card decline into BadRequestException with the Stripe message', async () => {
		stripeService.confirmPaymentIntent = jest.fn().mockRejectedValue(Object.assign(new Error('Your card was declined.'), { type: 'StripeCardError' }));

		await expect(service.pay(dto)).rejects.toThrow(new BadRequestException('Your card was declined.'));
	});
});

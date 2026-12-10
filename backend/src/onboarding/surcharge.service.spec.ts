import { SurchargeService, isSurchargeBypassed } from './surcharge.service';

describe('SurchargeService bypass (Zoho Bypass_CC_Surcharge)', () => {
	const creditCardToken = {
		payment_method_preview: {
			type: 'card',
			card: { brand: 'visa', funding: 'credit', country: 'US' },
			billing_details: { address: {} },
		},
	};

	const build = (bypassCcSurcharge: string | null) => {
		const onboardingRepository = { findRecordById: jest.fn().mockResolvedValue({ amount: '100.00', zipCode: '89104', bypassCcSurcharge }) };
		const stripeService = { retrieveConfirmationToken: jest.fn().mockResolvedValue(creditCardToken) };
		const yeeldService = { calculateSurcharge: jest.fn().mockResolvedValue({ surcharge: 300, rate: 3, transactionId: 'yt_1' }) };
		const service = new SurchargeService(onboardingRepository as any, stripeService as any, yeeldService as any);
		return { service, yeeldService };
	};

	it('surcharges a credit card when Bypass_CC_Surcharge is No', async () => {
		const { service, yeeldService } = build('No');
		const quote = await service.quote('rec', 'ctoken');
		expect(yeeldService.calculateSurcharge).toHaveBeenCalled();
		expect(quote).toMatchObject({ baseAmount: 10000, surcharge: 300, total: 10300, yeeldTransactionId: 'yt_1' });
	});

	it('does not surcharge a credit card or call Yeeld when Bypass_CC_Surcharge is Yes', async () => {
		const { service, yeeldService } = build('Yes');
		const quote = await service.quote('rec', 'ctoken');
		expect(yeeldService.calculateSurcharge).not.toHaveBeenCalled();
		expect(quote).toMatchObject({ baseAmount: 10000, surcharge: 0, total: 10000, surchargeRate: null, yeeldTransactionId: null, paymentMethodType: 'card' });
	});

	it('reads the flag case-insensitively and treats a missing value as No', () => {
		expect(isSurchargeBypassed({ bypassCcSurcharge: 'Yes' })).toBe(true);
		expect(isSurchargeBypassed({ bypassCcSurcharge: ' yes ' })).toBe(true);
		expect(isSurchargeBypassed({ bypassCcSurcharge: 'No' })).toBe(false);
		expect(isSurchargeBypassed({ bypassCcSurcharge: null })).toBe(false);
		expect(isSurchargeBypassed(null)).toBe(false);
	});
});

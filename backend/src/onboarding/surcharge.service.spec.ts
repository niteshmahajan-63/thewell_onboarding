import { ServiceUnavailableException } from '@nestjs/common';
import { SurchargeService } from './surcharge.service';

const creditPreview = {
	type: 'card',
	card: { brand: 'visa', funding: 'credit', country: 'US' },
	billing_details: { address: { country: 'US', state: 'WA', postal_code: '98039' } },
};

describe('SurchargeService', () => {
	let repository: { findRecordById: jest.Mock };
	let stripeService: { retrieveConfirmationToken: jest.Mock };
	let yeeldService: { calculateSurcharge: jest.Mock };
	let service: SurchargeService;

	const withPreview = (preview: any) =>
		stripeService.retrieveConfirmationToken.mockResolvedValue({ id: 'ctoken_1', payment_method_preview: preview });

	beforeEach(() => {
		repository = { findRecordById: jest.fn().mockResolvedValue({ amount: '100' }) };
		stripeService = { retrieveConfirmationToken: jest.fn() };
		yeeldService = { calculateSurcharge: jest.fn().mockResolvedValue({ surcharge: 300, transactionId: 'txn_1', rate: 3 }) };
		service = new SurchargeService(repository as any, stripeService as any, yeeldService as any);
	});

	it('credit card calls Yeeld', async () => {
		withPreview(creditPreview);

		const quote = await service.quote('rec_1', 'ctoken_1');

		expect(stripeService.retrieveConfirmationToken).toHaveBeenCalledWith('ctoken_1');
		expect(yeeldService.calculateSurcharge).toHaveBeenCalledWith({
			amount: 10000,
			cardBrand: 'visa',
			cardFunding: 'credit',
			issuerCountry: 'US',
			country: 'US',
			stateProvince: 'WA',
			postalCode: '98039',
			transactionId: undefined,
		});
		expect(quote).toEqual({ baseAmount: 10000, surcharge: 300, total: 10300, surchargeRate: 3, yeeldTransactionId: 'txn_1' });
	});

	it('uses the Zoho zip code with country US instead of the billing address', async () => {
		repository.findRecordById.mockResolvedValue({ amount: '100', zipCode: '10001' });
		withPreview({ ...creditPreview, billing_details: { address: { country: 'IN', state: null, postal_code: null } } });

		await service.quote('rec_1', 'ctoken_1');

		expect(yeeldService.calculateSurcharge).toHaveBeenCalledWith(expect.objectContaining({
			country: 'US',
			postalCode: '10001',
			stateProvince: undefined,
		}));
	});

	it('debit card skips Yeeld', async () => {
		withPreview({ ...creditPreview, card: { ...creditPreview.card, funding: 'debit' } });

		const quote = await service.quote('rec_1', 'ctoken_1');

		expect(yeeldService.calculateSurcharge).not.toHaveBeenCalled();
		expect(quote).toEqual({ baseAmount: 10000, surcharge: 0, total: 10000, surchargeRate: null, yeeldTransactionId: null });
	});

	it('ACH skips Yeeld', async () => {
		withPreview({ type: 'us_bank_account', billing_details: { address: {} } });

		const quote = await service.quote('rec_1', 'ctoken_1');

		expect(yeeldService.calculateSurcharge).not.toHaveBeenCalled();
		expect(quote.surcharge).toBe(0);
		expect(quote.total).toBe(10000);
	});

	it('passes previous transactionId', async () => {
		withPreview(creditPreview);

		await service.quote('rec_1', 'ctoken_1', 'txn_1');

		expect(yeeldService.calculateSurcharge).toHaveBeenCalledWith(expect.objectContaining({ transactionId: 'txn_1' }));
	});

	it('rounds dollar amount', async () => {
		repository.findRecordById.mockResolvedValue({ amount: '1234.56' });
		withPreview({ type: 'us_bank_account' });

		const quote = await service.quote('rec_1', 'ctoken_1');

		expect(quote.baseAmount).toBe(123456);
	});

	it('wraps a Yeeld failure in ServiceUnavailableException with a clear message', async () => {
		withPreview(creditPreview);
		yeeldService.calculateSurcharge.mockRejectedValue(new Error('Yeeld calculate surcharge failed (HTTP 500): boom'));

		const error = await service.quote('rec_1', 'ctoken_1').catch((e) => e);

		expect(error).toBeInstanceOf(ServiceUnavailableException);
		expect(error.message).toMatch(/debit card, ACH or bank transfer/);
	});

	it('throws when record is missing', async () => {
		repository.findRecordById.mockResolvedValue(null);

		await expect(service.quote('rec_x', 'ctoken_1')).rejects.toThrow(/not found/);
	});

	it('throws when record amount is not a positive number', async () => {
		repository.findRecordById.mockResolvedValue({ amount: 'abc' });

		await expect(service.quote('rec_1', 'ctoken_1')).rejects.toThrow(/amount/);
	});
});

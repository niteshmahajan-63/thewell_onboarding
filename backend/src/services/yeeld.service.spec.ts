import { of } from 'rxjs';
import { YeeldService } from './yeeld.service';

describe('YeeldService', () => {
	const originalEnv = process.env;
	let post: jest.Mock;
	let service: YeeldService;

	beforeEach(() => {
		process.env = { ...originalEnv, YEELD_API_KEY: 'test_key' };
		delete process.env.YEELD_API_URL;
		post = jest.fn();
		service = new YeeldService({ post } as any);
	});

	afterAll(() => {
		process.env = originalEnv;
	});

	it('calculateSurcharge posts to /api/v1/surcharge/ with bearer key', async () => {
		post.mockReturnValue(of({ data: { surcharge: 300, transactionId: 'txn_1', details: { surchargePercentageRate: 3 } } }));

		await service.calculateSurcharge({ amount: 10000, cardBrand: 'visa', cardFunding: 'credit', stateProvince: undefined });

		const [url, body, config] = post.mock.calls[0];
		expect(url).toBe('https://api.theyeeld.com/api/v1/surcharge/');
		expect(config.headers.Authorization).toBe('Bearer test_key');
		expect(body).toEqual({
			amount: 10000,
			currency: 'usd',
			vendor: 'stripe',
			paymentMethodType: 'card',
			cardBrand: 'visa',
			cardFunding: 'credit',
		});
		expect('stateProvince' in body).toBe(false);
	});

	it('maps response', async () => {
		post.mockReturnValue(of({ data: { surcharge: 300, transactionId: 'txn_1', details: { surchargePercentageRate: 3 } } }));

		const result = await service.calculateSurcharge({ amount: 10000 });

		expect(result).toEqual({ surcharge: 300, transactionId: 'txn_1', rate: 3 });
	});

	it('maps missing rate to null', async () => {
		post.mockReturnValue(of({ data: { surcharge: 0, transactionId: 'txn_2', details: { resolvedCustomerStateProvince: 'WA' } } }));

		const result = await service.calculateSurcharge({ amount: 10000 });

		expect(result).toEqual({ surcharge: 0, transactionId: 'txn_2', rate: null });
	});

	it('throws when Yeeld returns calculationError', async () => {
		post.mockReturnValue(of({ data: { surcharge: 0, transactionId: 'txn_3', calculationError: { message: 'x', type: 'y' } } }));

		await expect(service.calculateSurcharge({ amount: 10000 })).rejects.toThrow(/Yeeld/);
	});

	it('rejects a surcharge that is not whole cents', async () => {
		post.mockReturnValue(of({ data: { surcharge: 300.5, transactionId: 'txn_4', details: { surchargePercentageRate: 3 } } }));

		await expect(service.calculateSurcharge({ amount: 10000 })).rejects.toThrow(/invalid response/);
	});

	it('rounds the rate to 2 decimals', async () => {
		post.mockReturnValue(of({ data: { surcharge: 300, transactionId: 'txn_5', details: { surchargePercentageRate: 2.9999999 } } }));

		const result = await service.calculateSurcharge({ amount: 10000 });

		expect(result.rate).toBe(3);
	});

	it('capture posts amount', async () => {
		post.mockReturnValue(of({ data: { transactionId: 'txn_1', status: 'captured', surcharge: 300 } }));

		await service.capture('txn_1', 10300);

		const [url, body, config] = post.mock.calls[0];
		expect(url).toBe('https://api.theyeeld.com/api/v1/surcharge/txn_1/capture');
		expect(body).toEqual({ amount: 10300 });
		expect(config.headers.Authorization).toBe('Bearer test_key');
	});
});

import { OnboardingService } from './onboarding.service';

describe('OnboardingService.checkPaymentStatus', () => {
	let repository: any;
	let stripeService: any;
	let service: OnboardingService;

	beforeEach(() => {
		repository = { getStripePaymentRecord: jest.fn() };
		stripeService = { retrievePaymentIntent: jest.fn() };
		service = new OnboardingService(
			{} as any, repository, stripeService, {} as any, {} as any, {} as any, {} as any,
		);
	});

	it('returns no status when the record has no payment yet', async () => {
		repository.getStripePaymentRecord.mockResolvedValue(null);

		await expect(service.checkPaymentStatus('rec_1')).resolves.toEqual({ status: null, isMicrodeposits: false });
		expect(stripeService.retrievePaymentIntent).not.toHaveBeenCalled();
	});

	it('returns the stored status and microdeposit flag when a payment exists', async () => {
		repository.getStripePaymentRecord.mockResolvedValue({ paymentStatus: 'requires_action', paymentId: 'pi_1' });
		stripeService.retrievePaymentIntent.mockResolvedValue({ next_action: { type: 'verify_with_microdeposits' } });

		await expect(service.checkPaymentStatus('rec_1')).resolves.toEqual({ status: 'requires_action', isMicrodeposits: true });
	});
});

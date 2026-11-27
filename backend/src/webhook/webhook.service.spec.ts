import { WebhookService } from './webhook.service';

describe('WebhookService stripe events', () => {
	let webhookRepository: any;
	let stripeService: any;
	let yeeldService: any;
	let slackService: any;
	let zohoUpdateService: any;
	let service: WebhookService;

	const succeededEvent = (overrides: any = {}) => ({
		type: 'payment_intent.succeeded',
		data: {
			object: {
				id: 'pi_1',
				client_secret: 'cs_1',
				customer: 'cus_1',
				created: 1700000000,
				status: 'succeeded',
				amount: 10300,
				amount_received: 10300,
				payment_method: 'pm_1',
				...overrides,
			},
		},
	}) as any;

	beforeEach(() => {
		webhookRepository = {
			findStripePayment: jest.fn().mockResolvedValue({ zohoRecordId: 'r1', invoiceId: 'in_1', yeeldTransactionId: 'txn_1' }),
			storeStripePayment: jest.fn().mockResolvedValue({}),
		};
		stripeService = {
			getInvoice: jest.fn().mockResolvedValue({ id: 'in_1', hosted_invoice_url: 'https://invoice/in_1' }),
			getPaymentMethod: jest.fn().mockResolvedValue('Credit Card/Debit Card'),
		};
		yeeldService = { capture: jest.fn().mockResolvedValue(undefined) };
		slackService = { sendMessage: jest.fn().mockResolvedValue(undefined) };
		zohoUpdateService = { updateStripePayment: jest.fn().mockResolvedValue(undefined) };
		service = new WebhookService(
			{ get: jest.fn().mockReturnValue('x') } as any,
			webhookRepository,
			{ updateStepCompletionStatus: jest.fn() } as any,
			stripeService,
			{ emitPaymentSucceededToRecord: jest.fn(), emitPaymentErrorToRecord: jest.fn() } as any,
			zohoUpdateService,
			yeeldService,
			slackService,
		);
	});

	it('succeeded uses invoiceId from DB row', async () => {
		await service.handleStripeEvent(succeededEvent());

		expect(stripeService.getInvoice).toHaveBeenCalledWith('in_1');
		expect(webhookRepository.storeStripePayment).toHaveBeenCalledWith(expect.objectContaining({
			invoiceId: 'in_1',
			hostedInvoiceUrl: 'https://invoice/in_1',
		}));
	});

	it('succeeded captures in Yeeld', async () => {
		await service.handleStripeEvent(succeededEvent());

		expect(yeeldService.capture).toHaveBeenCalledWith('txn_1', 10300);
	});

	it('captures in Yeeld even when the Zoho update fails', async () => {
		zohoUpdateService.updateStripePayment.mockRejectedValue(new Error('zoho down'));

		await service.handleStripeEvent(succeededEvent());

		expect(yeeldService.capture).toHaveBeenCalledWith('txn_1', 10300);
	});

	it('no capture without yeeldTransactionId', async () => {
		webhookRepository.findStripePayment.mockResolvedValue({ zohoRecordId: 'r1', invoiceId: 'in_1', yeeldTransactionId: null });

		await service.handleStripeEvent(succeededEvent());

		expect(yeeldService.capture).not.toHaveBeenCalled();
	});

	it('Yeeld capture failure does not fail the webhook', async () => {
		yeeldService.capture.mockRejectedValue(new Error('Yeeld capture failed (HTTP 500): boom'));

		const result = await service.handleStripeEvent(succeededEvent());

		expect(result.success).toBe(true);
		expect(slackService.sendMessage).toHaveBeenCalledWith(expect.stringContaining('txn_1'));
	});

	it('processing keeps invoiceId from DB row', async () => {
		await service.handleStripeEvent({ ...succeededEvent({ status: 'processing' }), type: 'payment_intent.processing' });

		expect(webhookRepository.storeStripePayment).toHaveBeenCalledWith(expect.objectContaining({ invoiceId: 'in_1' }));
	});

	it('payment_failed keeps invoiceId from DB row', async () => {
		await service.handleStripeEvent({
			...succeededEvent({ status: 'requires_payment_method', last_payment_error: { message: 'declined', payment_method: { type: 'card' } } }),
			type: 'payment_intent.payment_failed',
		});

		expect(webhookRepository.storeStripePayment).toHaveBeenCalledWith(expect.objectContaining({ invoiceId: 'in_1' }));
	});
});

import { OnboardingService } from './onboarding.service';

describe('OnboardingService.getRecordById zip code', () => {
	let zohoService: any;
	let repository: any;
	let service: OnboardingService;

	const zohoRecord = (overrides: any = {}) => ({
		ID: 'rec_1',
		Calendly_Booking_URL: { value: '' },
		Custom_Pandadoc_URL: { value: '' },
		...overrides,
	});

	beforeEach(() => {
		zohoService = { getRecordById: jest.fn() };
		repository = { upsertClient: jest.fn().mockResolvedValue({ id: 1 }) };
		service = new OnboardingService(zohoService, repository, {} as any, {} as any, {} as any, {} as any, {} as any);
		jest.spyOn(service as any, 'createOrUpdateClientSteps').mockResolvedValue(undefined);
	});

	it.each([
		['98039', '98039'],
		[' 98039 ', '98039'],
		[2134, '02134'],
		['98039-1234', '98039-1234'],
		[undefined, null],
		['', null],
	])('saves Zip_Code %p as zipCode %p', async (zip, expected) => {
		zohoService.getRecordById.mockResolvedValue(zohoRecord({ Zip_Code: zip }));

		await service.getRecordById('rec_1');

		expect(repository.upsertClient).toHaveBeenCalledWith(expect.objectContaining({ zipCode: expected }));
	});
});

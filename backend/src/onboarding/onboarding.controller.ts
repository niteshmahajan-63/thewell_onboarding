import { Controller, Get, Query, Logger, Post, Body } from '@nestjs/common';
import { OnboardingService, PreparedInvoice } from './onboarding.service';
import { ApiResponse, createSuccessResponse } from '../common/utils';
import { GetRecordByIdDto, CompleteStepDto, CheckPaymentStatusDto, SendSlackMessageDto, CalculateSurchargeDto, PayDto, PrepareInvoiceDto, DownloadDueInvoiceDto } from './dto';
import { SurchargeService, SurchargeQuote } from './surcharge.service';

@Controller('api/onboarding')
export class OnboardingController {
	private readonly logger = new Logger(OnboardingController.name);

	constructor(
		private readonly onboardingService: OnboardingService,
		private readonly surchargeService: SurchargeService,
	) { }

	@Get('get-record')
	async getRecordWithSteps(
		@Query() query: GetRecordByIdDto
	): Promise<ApiResponse<{ record: Record<string, any>, steps: any[] }>> {
		const { recordId } = query;

		try {
			const result = await this.onboardingService.getRecordWithSteps(recordId);

			return createSuccessResponse(
				result,
				'Record and onboarding steps retrieved successfully'
			);
		} catch (error) {
			this.logger.error(`Failed to fetch record with steps for ${recordId}:`, error.message);
			throw error;
		}
	}

	@Get('records')
	async getRecords(): Promise<ApiResponse<Record<string, any>>> {
		try {
			const data = await this.onboardingService.getRecords();

			return createSuccessResponse(data, 'Records retrieved successfully');
		} catch (error) {
			this.logger.error(`Failed to fetch records:`, error.message);
			throw error;
		}
	}

	@Post('complete-step')
	async completeStep(
		@Body() completeStepDto: CompleteStepDto,
	): Promise<ApiResponse<any>> {
		this.logger.log(`Marking step ${completeStepDto.stepId} as complete for record: ${completeStepDto.zohoRecordId}`);

		try {
			const result = await this.onboardingService.completeStep(
				completeStepDto.zohoRecordId,
				completeStepDto.stepId
			);
			return createSuccessResponse(result, 'Step marked as completed successfully');
		} catch (error) {
			this.logger.error(`Failed to mark step ${completeStepDto.stepId} as complete for record ${completeStepDto.zohoRecordId}:`, error.message);
			throw error;
		}
	}

	@Post('pay')
	async pay(
		@Body() dto: PayDto,
	): Promise<ApiResponse<{ clientSecret: string; status: string }>> {
		try {
			const result = await this.onboardingService.pay(dto);
			return createSuccessResponse(result, 'Payment submitted successfully');
		} catch (error) {
			this.logger.error(`Failed to pay for record ${dto.recordId}:`, error.message);
			throw error;
		}
	}

	@Post('prepare-invoice')
	async prepareInvoice(
		@Body() dto: PrepareInvoiceDto,
	): Promise<ApiResponse<PreparedInvoice>> {
		try {
			const result = await this.onboardingService.prepareInvoice(dto);
			return createSuccessResponse(result, 'Invoice prepared successfully');
		} catch (error) {
			this.logger.error(`Failed to prepare invoice for record ${dto.recordId}:`, error.message);
			throw error;
		}
	}

	@Post('calculate-surcharge')
	async calculateSurcharge(
		@Body() dto: CalculateSurchargeDto,
	): Promise<ApiResponse<SurchargeQuote>> {
		try {
			const quote = await this.surchargeService.quote(dto.recordId, dto.confirmationTokenId, dto.yeeldTransactionId);
			return createSuccessResponse(quote, 'Surcharge calculated successfully');
		} catch (error) {
			this.logger.error(`Failed to calculate surcharge for record ${dto.recordId}:`, error.message);
			throw error;
		}
	}

	@Get('download-invoice')
	async downloadInvoice(
		@Query() query: GetRecordByIdDto
	): Promise<ApiResponse<string>> {
		const { recordId } = query;

		this.logger.log(`Downloading invoice for record: ${recordId}`);

		try {
			const pandadocSessionId = await this.onboardingService.downloadInvoice(recordId);
			return createSuccessResponse(pandadocSessionId, 'Invoice downloaded successfully');
		} catch (error) {
			this.logger.error(`Failed to download invoice for record ${recordId}:`, error.message);
			throw error;
		}
	}

	@Get('due-invoices')
	async getDueInvoices(
		@Query() query: GetRecordByIdDto
	): Promise<ApiResponse<{ card: boolean; bank: boolean }>> {
		try {
			const result = await this.onboardingService.getDueInvoices(query.recordId);
			return createSuccessResponse(result, 'Due invoices retrieved successfully');
		} catch (error) {
			this.logger.error(`Failed to get due invoices for record ${query.recordId}:`, error.message);
			throw error;
		}
	}

	@Get('download-due-invoice')
	async downloadDueInvoice(
		@Query() query: DownloadDueInvoiceDto
	): Promise<ApiResponse<string>> {
		const { recordId, method } = query;

		this.logger.log(`Downloading due invoice for record: ${recordId}`);

		try {
			const pandadocSessionId = await this.onboardingService.downloadDueInvoice(recordId, method);
			return createSuccessResponse(pandadocSessionId, 'Due invoice downloaded successfully');
		} catch (error) {
			this.logger.error(`Failed to download due invoice for record ${recordId}:`, error.message);
			throw error;
		}
	}

	@Get('check-payment-status')
	async checkPaymentStatus(
		@Query() query: CheckPaymentStatusDto
	): Promise<ApiResponse<{ status: string, isMicrodeposits: boolean }>> {
		const { recordId } = query;

		this.logger.log(`Checking payment status for recordId: ${recordId}`);

		try {
			const response = await this.onboardingService.checkPaymentStatus(recordId);
			return createSuccessResponse(response, 'Payment status checked successfully');
		} catch (error) {
			this.logger.error(`Failed to check payment status for recordId ${recordId}:`, error.message);
			throw error;
		}
	}

	@Post('send-slack-message')
	async sendSlackMessage(
		@Body() slackMessageDto: SendSlackMessageDto,
	): Promise<ApiResponse<null>> {
		this.logger.log(`Processing Slack message request`);

		try {
			await this.onboardingService.sendSlackMessage(slackMessageDto);
			return createSuccessResponse(null, 'Slack message sent successfully');
		} catch (error) {
			this.logger.error(`Failed to send Slack message:`, error.message);
			throw error;
		}
	}
}

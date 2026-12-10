import { Injectable, NotFoundException, Logger, ServiceUnavailableException } from '@nestjs/common';
import Stripe from 'stripe';
import { OnboardingRepository } from './onboarding.repository';
import { StripeService } from '../services/stripe.service';
import { YeeldService, YeeldSurchargeResult } from '../services/yeeld.service';

export const SURCHARGE_UNAVAILABLE_MESSAGE =
	'We could not calculate the credit card surcharge right now. Please try again, or pay with a debit card, ACH or bank transfer.';

export interface SurchargeQuote {
	baseAmount: number;
	surcharge: number;
	total: number;
	surchargeRate: number | null;
	yeeldTransactionId: string | null;
	/** Stripe payment method type of the ConfirmationToken (`card`, `us_bank_account`, ...); null for baseQuote. */
	paymentMethodType: string | null;
}

/** Zoho `Bypass_CC_Surcharge` (saved on the client as bypassCcSurcharge): "Yes" means this client is never surcharged. */
export function isSurchargeBypassed(record: { bypassCcSurcharge?: string | null } | null | undefined): boolean {
	return String(record?.bypassCcSurcharge ?? '').trim().toLowerCase() === 'yes';
}

/**
 * Works out the credit card surcharge for a record's payment from a Stripe ConfirmationToken.
 * Only credit cards are surcharged; every other payment method gets 0 without calling Yeeld.
 */
@Injectable()
export class SurchargeService {
	private readonly logger = new Logger(SurchargeService.name);

	constructor(
		private readonly onboardingRepository: OnboardingRepository,
		private readonly stripeService: StripeService,
		private readonly yeeldService: YeeldService,
	) { }

	async quote(recordId: string, confirmationTokenId: string, yeeldTransactionId?: string): Promise<SurchargeQuote> {
		const record = await this.getRecord(recordId);
		const baseAmount = this.toBaseAmount(record, recordId);
		const token = await this.stripeService.retrieveConfirmationToken(confirmationTokenId);
		const preview = token.payment_method_preview;

		if (!this.isCreditCard(preview) || isSurchargeBypassed(record)) {
			if (isSurchargeBypassed(record) && this.isCreditCard(preview)) {
				this.logger.log(`Surcharge bypassed for record ${recordId} (Zoho Bypass_CC_Surcharge = Yes)`);
			}
			return { baseAmount, surcharge: 0, total: baseAmount, surchargeRate: null, yeeldTransactionId: null, paymentMethodType: preview?.type ?? null };
		}

		const location = this.customerLocation(record, preview);
		let result: YeeldSurchargeResult;
		try {
			result = await this.yeeldService.calculateSurcharge({
				amount: baseAmount,
				cardBrand: preview.card.brand,
				cardFunding: preview.card.funding,
				issuerCountry: preview.card.country ?? undefined,
				...location,
				transactionId: yeeldTransactionId,
			});
		} catch (error) {
			this.logger.error(`Yeeld surcharge calculation failed for record ${recordId}: ${error.message}`);
			// 503 -> reported to Slack by the global filter; the frontend shows SURCHARGE_UNAVAILABLE_MESSAGE.
			throw new ServiceUnavailableException(SURCHARGE_UNAVAILABLE_MESSAGE);
		}

		this.logger.log(`Surcharge for record ${recordId}: ${result.surcharge} (rate ${result.rate})`);

		return {
			baseAmount,
			surcharge: result.surcharge,
			total: baseAmount + result.surcharge,
			surchargeRate: result.rate,
			yeeldTransactionId: result.transactionId,
			paymentMethodType: preview.type,
		};
	}

	/** Quote for methods that are never surcharged (ACH, bank transfer): the record amount only. */
	async baseQuote(recordId: string): Promise<SurchargeQuote> {
		const record = await this.getRecord(recordId);
		const baseAmount = this.toBaseAmount(record, recordId);
		return { baseAmount, surcharge: 0, total: baseAmount, surchargeRate: null, yeeldTransactionId: null, paymentMethodType: null };
	}

	private async getRecord(recordId: string): Promise<any> {
		const record = await this.onboardingRepository.findRecordById(recordId);
		if (!record) {
			throw new NotFoundException(`Record with ID ${recordId} not found`);
		}
		return record;
	}

	/**
	 * Customer location for Yeeld. The Zoho Zip_Code (saved on the client) is the source of truth;
	 * Zoho clients are US, so it is sent with country US. The card's billing address is only a
	 * fallback for records that have no zip code in Zoho.
	 */
	private customerLocation(record: any, preview: Stripe.ConfirmationToken.PaymentMethodPreview): { country?: string; stateProvince?: string; postalCode?: string } {
		if (record.zipCode) {
			return { country: 'US', stateProvince: undefined, postalCode: record.zipCode };
		}
		const address = preview.billing_details?.address;
		return {
			country: address?.country ?? undefined,
			stateProvince: address?.state ?? undefined,
			postalCode: address?.postal_code ?? undefined,
		};
	}

	/** Record amount (dollars, stored as a string) in integer cents. */
	private toBaseAmount(record: any, recordId: string): number {
		const cents = Math.round(Number(record.amount) * 100);
		if (!Number.isFinite(cents) || cents <= 0) {
			throw new Error(`Invalid payment amount for record ${recordId}`);
		}
		return cents;
	}

	private isCreditCard(preview: Stripe.ConfirmationToken.PaymentMethodPreview): boolean {
		return preview?.type === 'card' && preview.card?.funding === 'credit';
	}
}

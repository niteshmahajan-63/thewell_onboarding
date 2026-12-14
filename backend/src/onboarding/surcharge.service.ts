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

/**
 * Links whose Zoho record was created before this moment are "old links" and are never surcharged.
 * US Central (America/Chicago) wall-clock time, the same timezone Zoho `Added_Time` is in.
 * Compared as a sortable "yyyy-MM-dd HH:mm:ss" string, so no timezone conversion is needed.
 */
export const OLD_LINK_CUTOFF = '2026-12-14 00:00:00';

const ZOHO_MONTHS: Record<string, string> = {
	jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06',
	jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12',
};

const oldLinkLogger = new Logger('SurchargeBypass');

/** Zoho "14-Dec-2026 00:27:12" -> "2026-12-14 00:27:12"; null when the value does not match that format. */
export function parseZohoDateTime(value: string | null | undefined): string | null {
	// Tolerant of 1-digit day/hour and extra whitespace; anything else (e.g. AM/PM) returns null.
	const match = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})\s+(\d{1,2}):(\d{2}):(\d{2})$/.exec(String(value ?? '').trim());
	if (!match) return null;
	const [, day, monthName, year, hours, minutes, seconds] = match;
	const month = ZOHO_MONTHS[monthName.toLowerCase()];
	if (!month) return null;
	return `${year}-${month}-${day.padStart(2, '0')} ${hours.padStart(2, '0')}:${minutes}:${seconds}`;
}

/**
 * True when the Zoho record was added before OLD_LINK_CUTOFF. A missing or unparseable
 * Added_Time is not treated as old, so the surcharge applies (logged as a warning).
 */
export function isOldLink(record: { zohoAddedTime?: string | null } | null | undefined): boolean {
	const addedTime = parseZohoDateTime(record?.zohoAddedTime);
	if (!addedTime) {
		oldLinkLogger.warn(`Zoho Added_Time missing or unparseable (${JSON.stringify(record?.zohoAddedTime ?? null)}); treating the link as new`);
		return false;
	}
	return addedTime < OLD_LINK_CUTOFF;
}

/**
 * No surcharge for this client: Zoho `Bypass_CC_Surcharge` (saved as bypassCcSurcharge) is "Yes",
 * or the link is an old link (Zoho Added_Time, saved as zohoAddedTime, before OLD_LINK_CUTOFF).
 */
export function isSurchargeBypassed(
	record: { bypassCcSurcharge?: string | null; zohoAddedTime?: string | null } | null | undefined,
): boolean {
	if (String(record?.bypassCcSurcharge ?? '').trim().toLowerCase() === 'yes') return true;
	return isOldLink(record);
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

		const isCredit = this.isCreditCard(preview);
		const bypassed = isCredit && isSurchargeBypassed(record);
		if (!isCredit || bypassed) {
			if (bypassed) {
				this.logger.log(`Surcharge bypassed for record ${recordId} (Zoho Bypass_CC_Surcharge = Yes or old link)`);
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

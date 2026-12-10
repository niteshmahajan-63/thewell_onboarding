export interface OnboardingStep {
    id: string;
    title: string;
    name: string;
    type: string;
    isCompleted: boolean;
    isRequired: boolean;
}

export interface OnboardingRecordResponse {
    success: boolean;
    message: string;
    timestamp: string;
    statusCode: number;
    data: {
        record: OnboardingRecord,
        steps: OnboardingStep[],
        pandadoc_session_id: string;
    };
}

export interface OnboardingRecord {
    Stripe_Required: string;
    Deal_ID: string;
    PandaDoc_ID: string;
    Payment_Link: string;
    Contact_Name: string;
    Intake_Meeting_Required: string;
    Agreement_Name: string;
    Agreement_Required: string;
    Contact_ID: string;
    Deal_Name: string;
    Company_ID: string;
    Company_Name: string;
    ID: string;
    Agreement_ID: string;
    dbId: number
    /** Zoho Zip_Code, normalized by the backend (leading zeros restored). */
    zipCode: string | null;
    /** Zoho "Yes" / "No": "Yes" turns the credit card surcharge off for this client. */
    Bypass_CC_Surcharge?: string | null;
    Amount: number;
    Calendly_Booking_URL: {
        url: string;
        value: string;
    };
    Customer_Email: string;
    Deactivated_Link: string;
    Custom_Pandadoc_URL: {
        url: string;
        value: string;
    }
}

export interface CheckoutSessionRequest {
    recordId: string;
}

export interface CheckoutSessionResponse {
    success: boolean;
    message: string;
    timestamp: string;
    statusCode: number;
    data: {
        sessionUrl: string;
    };
}

export interface CompleteStepRequest {
    zohoRecordId: string;
    stepId: number;
}

export interface CompleteStepResponse {
    success: boolean;
    message: string;
    timestamp: string;
    statusCode: number;
    data: {
        id: number;
        zohoRecordId: string;
        stepId: number;
        isCompleted: boolean;
    };
}

/** All amounts are integer cents. */
export interface SurchargeQuote {
    baseAmount: number;
    surcharge: number;
    total: number;
    surchargeRate: number | null;
    yeeldTransactionId: string | null;
}

export interface CalculateSurchargeRequest {
    recordId: string;
    confirmationTokenId: string;
    yeeldTransactionId?: string;
}

export type PaymentMethodChoice = 'card' | 'us_bank_account' | 'customer_balance';

/** Whether a due invoice is kept for card, and for ACH/bank transfer (they share one). */
export interface DueInvoices {
    card: boolean;
    bank: boolean;
}

export interface PrepareInvoiceRequest {
    recordId: string;
    method: PaymentMethodChoice;
    confirmationTokenId?: string;
    yeeldTransactionId?: string;
}

export interface PreparedInvoice {
    quote: SurchargeQuote;
    invoiceId: string;
}

export interface PayRequest {
    recordId: string;
    confirmationTokenId: string;
    yeeldTransactionId?: string;
    expectedSurcharge: number;
    returnUrl: string;
}

export interface PayResult {
    clientSecret: string;
    status: string;
}

export interface ApiEnvelope<T> {
    success: boolean;
    message: string;
    timestamp: string;
    statusCode: number;
    data: T;
}

export interface DownloadInvoiceResponse {
    success: boolean;
    message: string;
    timestamp: string;
    statusCode: number;
    data: string;
}

export interface PaymentStatusResponse {
    success: boolean;
    message: string;
    timestamp: string;
    statusCode: number;
    data: {
        status: string;
        isMicrodeposits: boolean;
    };
}
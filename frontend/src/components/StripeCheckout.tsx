import React, { useState, useEffect, useRef, useMemo } from 'react'
import { io, Socket } from 'socket.io-client';
import { Button } from './ui/button'
import { useOnboardingContext } from '../contexts/OnboardingContext'
import { ApiRequestError, calculateSurcharge, checkPaymentStatus, downloadInvoice, pay } from '../services/onboardingService'
import PaymentStatusModal from './PaymentStatusModal'
import type { SurchargeQuote } from '../types/onboarding.types'
import {
    Elements,
    useStripe,
    useElements,
    PaymentElement
} from '@stripe/react-stripe-js'
import { loadStripe } from '@stripe/stripe-js'
import type { Appearance as StripeAppearance, StripeElementsOptions } from '@stripe/stripe-js'
import { env } from '../config/env'

interface StripeCheckoutProps {
    handleStepComplete: (completed: boolean) => void;
}

interface CheckoutFormProps {
    handleStepComplete: (completed: boolean) => void;
    recordId: string;
    email: string;
}

interface Appearance extends StripeAppearance {
    layout?: {
        type: 'tabs' | 'accordion' | 'spacedAccordionItems';
        defaultCollapsed?: boolean;
    };
}

const stripePromise = loadStripe(env.STRIPE_PUBLISHABLE_KEY);

const PAYMENT_METHOD_TYPES = ['card', 'us_bank_account', 'customer_balance'];

const SURCHARGE_UNAVAILABLE_MESSAGE =
    'We could not calculate the credit card surcharge right now. Please try again, or pay with a debit card, ACH or bank transfer.';

const paymentErrorMessage = (err: unknown): string => {
    if (err instanceof ApiRequestError && err.status === 503) {
        return SURCHARGE_UNAVAILABLE_MESSAGE;
    }
    return err instanceof Error ? err.message : 'An unexpected payment error occurred.';
};

const formatCents = (cents: number) =>
    (cents / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' });

const appearance: Appearance = {
    theme: 'flat',
    variables: {
        fontFamily: ' "Gill Sans", sans-serif',
        fontLineHeight: '1.5',
        borderRadius: '10px',
        colorBackground: '#F6F8FA',
        accessibleColorOnColorPrimary: '#262626'
    },
    layout: {
        type: 'tabs',
        defaultCollapsed: false,
    },
    rules: {
        '.Block': {
            backgroundColor: 'var(--colorBackground)',
            boxShadow: 'none',
            padding: '12px'
        },
        '.Input': {
            padding: '12px'
        },
        '.Input:disabled, .Input--invalid:disabled': {
            color: 'lightgray'
        },
        '.Tab': {
            padding: '10px 12px 8px 12px',
            border: 'none'
        },
        '.Tab:hover': {
            border: 'none',
            boxShadow: '0px 1px 1px rgba(0, 0, 0, 0.03), 0px 3px 7px rgba(18, 42, 66, 0.04)'
        },
        '.Tab--selected, .Tab--selected:focus, .Tab--selected:hover': {
            border: 'none',
            backgroundColor: '#fff',
            boxShadow: '0 0 0 1.5px var(--colorPrimaryText), 0px 1px 1px rgba(0, 0, 0, 0.03), 0px 3px 7px rgba(18, 42, 66, 0.04)'
        },
        '.Label': {
            fontWeight: '500'
        }
    }
};

const CheckoutForm: React.FC<CheckoutFormProps> = ({ handleStepComplete, recordId, email }) => {
    const [isLoading, setIsLoading] = useState(false);
    const [message, setMessage] = useState<string | null>(null);
    const [paymentStatus, setPaymentStatus] = useState<'idle' | 'processing' | 'succeeded' | 'failed'>('idle');
    const [showStatusModal, setShowStatusModal] = useState(false);
    const [socketConnected, setSocketConnected] = useState(false);
    const [isPaymentElementReady, setIsPaymentElementReady] = useState(false);
    const [step, setStep] = useState<'entry' | 'review'>('entry');
    const [quote, setQuote] = useState<SurchargeQuote | null>(null);
    const [confirmationTokenId, setConfirmationTokenId] = useState<string | null>(null);
    const yeeldTransactionIdRef = useRef<string | null>(null);
    const stripe = useStripe();
    const elements = useElements();
    const socketRef = useRef<Socket | null>(null);
    const { setnextAction } = useOnboardingContext();

    useEffect(() => {
        console.info(socketConnected);

        if (recordId) {
            const fetchPaymentStatus = async () => {
                try {
                    const paymentResponse = await checkPaymentStatus(recordId);

                    if (paymentResponse.status == 'processing') {
                        setPaymentStatus('processing');
                        setMessage('Processing your payment – please don’t refresh or close this window.');
                        setShowStatusModal(true);
                    } else if (paymentResponse.status == 'requires_action' && paymentResponse.isMicrodeposits == true) {
                        setnextAction(true);
                    } else if (paymentResponse.status == 'succeeded') {
                        setMessage('Payment successful!');
                        setPaymentStatus('succeeded');
                        handleStepComplete(true);
                    }
                } catch (err) {
                    console.error('Stripe payment intent error:', err);
                }
            };

            fetchPaymentStatus();
        }

        if (recordId && !socketRef.current) {
            const socket = io(`${env.SOCKET_URL}`, {
                transports: ['websocket'],
                forceNew: true,
                timeout: 20000,
                reconnection: true,
                reconnectionAttempts: 5,
                reconnectionDelay: 1000,
            });

            socketRef.current = socket;

            socket.on('connect', () => {
                setSocketConnected(true);
                socket.emit('join', { recordID: recordId });
            });

            socket.on('payment_failed', (data: { paymentId: string; error: string }) => {
                setMessage(data.error);
                setPaymentStatus('failed');
                setShowStatusModal(true);
            });

            socket.on('payment_succeeded', (data: { paymentId: string }) => {
                console.info('Payment succeeded:', data);
                setMessage('Payment successful!');
                setPaymentStatus('succeeded');
                setShowStatusModal(false);
                if (handleStepComplete) {
                    handleStepComplete(true);
                }
                setIsLoading(false);
            });

            socket.on('connect_error', () => {
                setSocketConnected(false);
            });

            socket.on('disconnect', () => {
                setSocketConnected(false);
            });

            socket.on('reconnect', () => {
                setSocketConnected(true);
                socket.emit('join', { recordID: recordId });
            });
        }

        return () => {
            if (socketRef.current) {
                socketRef.current.disconnect();
                socketRef.current = null;
                setSocketConnected(false);
            }
        };
    }, [recordId]);

    const resetToEntry = () => {
        setStep('entry');
        setQuote(null);
        setConfirmationTokenId(null);
    };

    const applyPaymentStatus = (status: string, nextActionType?: string) => {
        switch (status) {
            case 'succeeded':
                setMessage('Payment successful!');
                setPaymentStatus('succeeded');
                setShowStatusModal(true);
                if (handleStepComplete) {
                    handleStepComplete(true);
                }
                break;

            case 'processing':
                setMessage('Processing your payment – please don’t refresh or close this window.');
                setPaymentStatus('processing');
                setShowStatusModal(true);
                break;

            case 'requires_action':
                if (nextActionType === 'verify_with_microdeposits') {
                    setnextAction(true);
                }
                break;

            default:
                setMessage(`Payment status: ${status}`);
                setShowStatusModal(true);
                break;
        }
    };

    const showFailure = (errorMessage: string) => {
        setMessage(errorMessage);
        setShowStatusModal(true);
        setPaymentStatus('failed');
    };

    const submitPayment = async (tokenId: string, currentQuote: SurchargeQuote) => {
        if (!stripe) {
            return;
        }

        try {
            const result = await pay({
                recordId,
                confirmationTokenId: tokenId,
                yeeldTransactionId: currentQuote.yeeldTransactionId ?? undefined,
                expectedSurcharge: currentQuote.surcharge,
                returnUrl: window.location.href,
            });

            if (result.status !== 'requires_action') {
                applyPaymentStatus(result.status);
                return;
            }

            const { paymentIntent: pending } = await stripe.retrievePaymentIntent(result.clientSecret);
            if (pending?.next_action?.type === 'verify_with_microdeposits') {
                applyPaymentStatus('requires_action', 'verify_with_microdeposits');
                return;
            }

            const { error, paymentIntent } = await stripe.handleNextAction({ clientSecret: result.clientSecret });
            if (error) {
                resetToEntry();
                showFailure(error.message || 'Payment authentication failed.');
                return;
            }
            if (paymentIntent) {
                applyPaymentStatus(paymentIntent.status, paymentIntent.next_action?.type);
            }
        } catch (err) {
            console.error('Payment error:', err);
            // A ConfirmationToken is single-use, so any retry starts again from the Payment Element.
            resetToEntry();
            if (err instanceof ApiRequestError && err.status === 409) {
                showFailure('The payment total changed. Please review it and click Pay again.');
                return;
            }
            showFailure(paymentErrorMessage(err));
        }
    };

    const handleSubmit = async (e: React.FormEvent) => {
        e.preventDefault();

        if (!stripe || !elements || !isPaymentElementReady || isLoading) {
            return;
        }

        setIsLoading(true);
        setMessage(null);
        setShowStatusModal(false);

        try {
            if (step === 'review' && quote && confirmationTokenId) {
                await submitPayment(confirmationTokenId, quote);
                return;
            }

            const { error: submitError } = await elements.submit();
            if (submitError) {
                return;
            }

            const { error, confirmationToken } = await stripe.createConfirmationToken({
                elements,
                params: {
                    payment_method_data: {
                        billing_details: {
                            email: email,
                        }
                    },
                    return_url: window.location.href,
                },
            });

            if (error || !confirmationToken) {
                showFailure(error?.message || 'An unexpected error occurred.');
                return;
            }

            const newQuote = await calculateSurcharge({
                recordId,
                confirmationTokenId: confirmationToken.id,
                yeeldTransactionId: yeeldTransactionIdRef.current ?? undefined,
            });
            if (newQuote.yeeldTransactionId) {
                yeeldTransactionIdRef.current = newQuote.yeeldTransactionId;
            }

            if (newQuote.surcharge > 0) {
                setQuote(newQuote);
                setConfirmationTokenId(confirmationToken.id);
                setStep('review');
                return;
            }

            await submitPayment(confirmationToken.id, newQuote);
        } catch (err) {
            console.error('Payment error:', err);
            showFailure(paymentErrorMessage(err));
        } finally {
            setIsLoading(false);
        }
    };


    const handleCloseModal = () => {
        setShowStatusModal(false);
        setPaymentStatus('idle');
        setMessage(null);
    };

    const isPaymentUnavailable = isLoading || !stripe || !elements || !isPaymentElementReady || paymentStatus === 'processing';

    return (
        <form onSubmit={handleSubmit} className="w-full">
            <div className={`mb-4 sm:mb-6 max-w-lg mx-auto ${step === 'review' ? 'hidden' : ''}`}>
                <div className="border border-gray-300 rounded-md p-3 sm:p-4 bg-white shadow-sm transition-all hover:shadow">
                    <PaymentElement
                        onReady={() => setIsPaymentElementReady(true)}
                        options={{
                            layout: {
                                type: 'tabs',
                                defaultCollapsed: false,
                                radios: false,
                                spacedAccordionItems: false
                            },
                            fields: {
                                billingDetails: {
                                    email: 'never'
                                }
                            },
                            paymentMethodOrder: ['card', 'us_bank_account'],
                            // Link (and the Klarna it offers as a funding source) would confirm as type `link`,
                            // which our PaymentIntent does not accept and which would skip the credit card surcharge.
                            wallets: { link: 'never' },
                        }}
                    />
                </div>
                <p className="mt-3 text-xs text-gray-500 leading-relaxed">
                    A surcharge applies to credit card payments only and does not exceed our cost of card acceptance.
                    There is no surcharge for debit cards, ACH or bank transfer. The exact amount is shown before you pay.
                </p>
            </div>

            {step === 'review' && quote && (
                <div className="mb-4 sm:mb-6 max-w-lg mx-auto border border-gray-300 rounded-md p-3 sm:p-4 bg-white shadow-sm">
                    <h2 className="text-sm font-semibold text-gray-900 mb-3">Review your payment</h2>
                    <dl className="space-y-2 text-sm">
                        <div className="flex justify-between">
                            <dt className="text-gray-600">Engagement Setup Fee</dt>
                            <dd className="text-gray-900">{formatCents(quote.baseAmount)}</dd>
                        </div>
                        <div className="flex justify-between">
                            <dt className="text-gray-600">
                                Credit card surcharge{quote.surchargeRate !== null ? ` (${quote.surchargeRate}%)` : ''}
                            </dt>
                            <dd className="text-gray-900">{formatCents(quote.surcharge)}</dd>
                        </div>
                        <div className="flex justify-between border-t border-gray-200 pt-2 font-semibold">
                            <dt className="text-gray-900">Total</dt>
                            <dd className="text-gray-900">{formatCents(quote.total)}</dd>
                        </div>
                    </dl>
                    <p className="mt-3 text-xs text-gray-500 leading-relaxed">
                        This surcharge applies because you are paying with a credit card. Pay with a debit card, ACH or bank transfer to avoid it.
                    </p>
                    <button
                        type="button"
                        onClick={resetToEntry}
                        disabled={isLoading}
                        className="mt-3 text-sm font-medium underline text-gray-700 hover:text-gray-900 disabled:opacity-50"
                    >
                        Change payment method
                    </button>
                </div>
            )}

            {showStatusModal && paymentStatus !== 'idle' && message && (
                <PaymentStatusModal
                    status={paymentStatus}
                    message={message}
                    onClose={paymentStatus === 'failed' ? handleCloseModal : undefined}
                />
            )}

            <div className="max-w-lg mx-auto">
                <Button
                    type="submit"
                    disabled={isPaymentUnavailable}
                    className={`px-6 py-3 w-full rounded-md font-medium transition-all duration-200 ${isPaymentUnavailable
                        ? 'opacity-70 cursor-not-allowed'
                        : 'transform hover:-translate-y-0.5 hover:shadow-lg'
                        }`}
                    style={{
                        backgroundColor: isPaymentUnavailable ? '#D4BC76' : '#BE9E44',
                        color: '#fff',
                    }}
                    onMouseOver={(e) => {
                        if (!isPaymentUnavailable) {
                            e.currentTarget.style.backgroundColor = '#967D35'
                        }
                    }}
                    onMouseOut={(e) => {
                        if (!isPaymentUnavailable) {
                            e.currentTarget.style.backgroundColor = '#BE9E44'
                        }
                    }}
                >
                    {isLoading ? (
                        <span className="flex items-center justify-center space-x-2">
                            <svg className="animate-spin h-5 w-5 text-white" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
                                <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                                <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
                            </svg>
                            <span>Processing...</span>
                        </span>
                    ) : step === 'review' && quote ? `Pay ${formatCents(quote.total)}` : 'Pay Now'}
                </Button>
            </div>
        </form>
    );
};

const StripeCheckout: React.FC<StripeCheckoutProps> = ({ handleStepComplete }) => {
    const { recordId, companyName, amount, email } = useOnboardingContext();
    const amountInCents = Math.round(Number(amount) * 100);
    const hasValidAmount = Number.isFinite(amountInCents) && amountInCents > 0;

    const options: StripeElementsOptions = useMemo(() => ({
        mode: 'payment',
        amount: hasValidAmount ? amountInCents : 0,
        currency: 'usd',
        paymentMethodTypes: PAYMENT_METHOD_TYPES,
        appearance,
    }), [amountInCents, hasValidAmount]);

    const handleDownloadInvoice = async () => {
        try {
            const data = await downloadInvoice(recordId);
            if (data) {
                window.open(data.data, '_blank');
            } else {
                console.error('Could not download invoice. Please contact support.');
            }
        } catch (err) {
            console.error('Error downloading invoice:', err);
        }
    };

    return (
        <div className="w-full min-h-screen flex flex-col lg:flex-row bg-gray-50 overflow-x-hidden">
            {/* Left Panel */}
            <div className="w-full lg:w-1/2 flex flex-col py-3 px-4 sm:px-5 relative bg-white">
                {/* Rest of the content centered */}
                <div className="flex flex-1">
                    <div className="flex flex-col items-center justify-center w-full">
                        {/* Logo - Aligned with image left edge */}
                        <div className="mb-8 lg:mb-20 w-full max-w-[30rem] px-4 sm:px-0 text-left">
                            <div className="flex items-center gap-3">
                                <div className="bg-well-charcoal rounded-lg p-2 flex items-center justify-center">
                                    <img src="/the-well-mark-gold.png" alt="The Well Logo" className="h-12 w-12 sm:h-14 sm:w-14" />
                                </div>
                                <span className="text-black text-xl sm:text-2xl font-semibold tracking-tight">
                                    THE WELL
                                </span>
                            </div>
                        </div>

                        {/* Plan Information - Aligned with image left edge */}
                        <div className="mb-8 w-full max-w-[30rem] px-4 sm:px-0 text-left">
                            <div className="inline-flex items-center py-1 rounded-full bg-white/10 mb-3">
                                <span className="text-black text-sm font-medium">{companyName || 'Company'}</span>
                            </div>
                            <div className="flex items-baseline justify-start">
                                <span className="text-xl sm:text-2xl font-bold text-black leading-none">
                                    ${amount ? Number(amount).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '0.00'}
                                </span>
                            </div>
                        </div>

                        {/* Center Section - Large Visual Card */}
                        <div className="flex items-center justify-center mb-6 relative w-full px-4 sm:px-0">
                            <img
                                src="/78792.jpg"
                                alt="Visual Card"
                                className="w-full max-w-[30rem] h-auto aspect-[16/9] object-cover rounded-2xl shadow-2xl border border-white/20 bg-white/10 backdrop-blur-sm"
                            />
                            <button
                                className="absolute top-4 left-1/2 transform -translate-x-1/2 px-3 sm:px-4 py-1.5 sm:py-2 rounded-full shadow-lg transition-all duration-200 text-sm sm:text-base font-medium"
                                style={{
                                    backgroundColor: '#BE9E44',
                                    color: '#fff',
                                    transition: 'background-color 0.2s ease-in-out'
                                }}
                                onMouseOver={(e) => e.currentTarget.style.backgroundColor = '#967D35'}
                                onMouseOut={(e) => e.currentTarget.style.backgroundColor = '#BE9E44'}
                                onClick={handleDownloadInvoice}
                            >
                                Download Invoice
                            </button>
                        </div>
                    </div>
                </div>

            </div>

            {/* Right Panel */}
            <div className="w-full lg:w-1/2 flex flex-col justify-start lg:justify-center px-4 sm:px-8 py-4 bg-white min-h-screen overflow-y-auto">
                <div className="max-w-lg mx-auto w-full px-4 sm:px-0">
                    {/* Header */}
                    <div className="mb-4">
                        <h1 className="text-lg sm:text-xl font-bold text-gray-900 mb-2 leading-tight">
                            Complete Your Payment
                        </h1>
                        <p className="text-gray-600 text-xs sm:text-sm leading-relaxed">
                            Your payment receipt will be ready to download after you finish the onboarding steps.
                        </p>
                    </div>

                    {/* Payment Form */}
                    {!hasValidAmount ? (
                        <div className="flex flex-col items-center justify-center py-4 sm:py-6">
                            <div className="relative">
                                <div className="animate-spin rounded-full h-5 w-5 sm:h-6 sm:w-6 border-2 border-gray-200 border-t-well-gold"></div>
                                <div className="absolute inset-0 rounded-full border-2 border-gray-100"></div>
                            </div>
                            <p className="mt-3 text-gray-500 text-xs sm:text-sm">Initializing secure payment...</p>
                        </div>
                    ) : (
                        <div className="bg-white border border-gray-200 rounded-lg p-3 sm:p-6 shadow-sm hover:shadow-md transition-all duration-200">
                            <Elements stripe={stripePromise} options={options}>
                                <CheckoutForm
                                    handleStepComplete={handleStepComplete}
                                    recordId={recordId}
                                    email={email || ''}
                                />
                            </Elements>
                        </div>
                    )}
                </div>
            </div>
        </div>
    );
};

export default StripeCheckout

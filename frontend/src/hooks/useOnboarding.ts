import { useState, useEffect, useCallback } from 'react'
import { getOnboardingByRecordId } from '../services/onboardingService'
import type { OnboardingStep, OnboardingRecord } from '../types/onboarding.types'

export const useOnboarding = (recordId: string) => {
    const [currentStep, setCurrentStep] = useState(1)
    const [deactivatedLink, setDeactivatedLink] = useState<string | null>(null)
    const [completedSteps, setCompletedSteps] = useState<Set<string>>(new Set())
    const [pandaDocSessionId, setPandaDocSessionId] = useState<string | null>(null)
    const [pandaDocMode, setPandaDocMode] = useState<string | null>(null)
    const [customPandadocUrl, setcustomPandadocUrl] = useState<string | null>(null)
    const [companyName, setCompanyName] = useState<string | null>(null)
    const [amount, setAmount] = useState<number | null>(null)
    const [email, setEmail] = useState<string | null>(null)
    const [zipCode, setZipCode] = useState<string | null>(null)
    const [bypassCcSurcharge, setBypassCcSurcharge] = useState(false)
    const [calendlyBookingURL, setCalendlyBookingURL] = useState<string | null>(null)
    const [isLoading, setIsLoading] = useState(true)
    const [error, setError] = useState<string | null>(null)
    const [onboardingConfig, setOnboardingConfig] = useState<OnboardingRecord | null>(null)
    const [steps, setSteps] = useState<OnboardingStep[]>([])
    const [nextAction, setnextAction] = useState(false);
    const [isStripePayment, setIsStripePayment] = useState(false);

    const loadOnboardingData = useCallback(async () => {
        if (!recordId || recordId.trim() === '') return

        try {
            setIsLoading(true)
            setError(null)

            const response = await getOnboardingByRecordId(recordId)
            const record = response.data.record
            const steps = response.data.steps
            const pandadoc_session_id = response.data.pandadoc_session_id
            setEmail(record.Customer_Email || null)
            setZipCode(record.zipCode || null)
            // Computed by the backend: Zoho Bypass_CC_Surcharge = Yes, or an old link (created before the cutoff).
            setBypassCcSurcharge(record.surchargeBypassed === true)

            setOnboardingConfig(record)
            setDeactivatedLink(record.Deactivated_Link)
            setSteps(steps)
            setCompanyName(record.Company_Name || null)
            setAmount(record.Amount || null)
            setCalendlyBookingURL(record.Calendly_Booking_URL.value)

            if(record.Agreement_Required === 'Yes' && record.PandaDoc_ID) {
                setPandaDocMode("regular");
                setPandaDocSessionId(pandadoc_session_id)
            } else if (record.Agreement_Required === 'Yes' && !record.PandaDoc_ID) {
                setPandaDocMode("custom");
                setcustomPandadocUrl(record.Custom_Pandadoc_URL.value);
            }

            // Start on the first step that isn't completed (steps come ordered from the backend).
            // If all are completed, use the last one so the "all completed" screen still shows.
            const startStep = steps.find(step => !step.isCompleted) ?? steps[steps.length - 1]
            if (startStep) {
                setCurrentStep(Number(startStep.id))
            }

            if (record.Stripe_Required === "Yes") {
                setIsStripePayment(true);
            }
            
            const completedStepIds = new Set<string>()
            steps.forEach(step => {
                if (step.isCompleted) {
                    const stepId = String(step.id);
                    completedStepIds.add(stepId);
                }
            })
            setCompletedSteps(completedStepIds)

        } catch (error) {
            // Record doesn't exist in Zoho -> treat the link as expired
            if ((error as { notFound?: boolean })?.notFound) {
                setDeactivatedLink("true")
                return
            }
            console.error('Failed to load onboarding data:', error)
            setError(error instanceof Error ? error.message : 'Failed to load onboarding data')
        } finally {
            setIsLoading(false)
        }
    }, [recordId])

    useEffect(() => {
        loadOnboardingData()
    }, [loadOnboardingData])

    return {
        recordId,
        currentStep,
        setCurrentStep,
        completedSteps,
        setCompletedSteps,
        pandaDocSessionId,
        pandaDocMode,
        customPandadocUrl,
        deactivatedLink,
        companyName,
        amount,
        email,
        zipCode,
        bypassCcSurcharge,
        calendlyBookingURL,
        isLoading,
        error,
        onboardingConfig,
        steps,
        loadOnboardingData,
        nextAction,
        setnextAction,
        isStripePayment
    }
}

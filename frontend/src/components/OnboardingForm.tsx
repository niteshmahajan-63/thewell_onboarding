import React, { useState, useEffect } from 'react'
import { Card, CardContent, CardHeader, CardTitle } from './ui/card'
import PandaDocSigning from './PandaDocSigning'
import StripeCheckout from './StripeCheckout'
import CalendlyBooking from './CalendlyBooking'
import { completeStep, downloadReceipt } from '../services/onboardingService'

interface Step {
    id: string | number;
    title: string;
    name: string;
    type: string;
}

interface OnboardingFormProps {
    currentStep: number;
    steps: Step[];
    setCurrentStep: (step: number) => void;
    pandaDocMode: string | null;
    recordId: string;
    completedSteps: Set<string>;
    setCompletedSteps: (steps: Set<string> | ((prev: Set<string>) => Set<string>)) => void;
    isStripePayment: boolean;
}

const OnboardingForm: React.FC<OnboardingFormProps> = ({
    currentStep,
    steps,
    setCurrentStep,
    pandaDocMode,
    recordId,
    completedSteps,
    setCompletedSteps,
    isStripePayment
}) => {

    const [stepCompleting, setStepCompleting] = useState(false)

    const getCurrentStepObject = () => {
        return steps.find(step => String(step.id) === String(currentStep))
    }

    const getNextStep = () => {
        const currentIndex = steps.findIndex(step => String(step.id) === String(currentStep))
        return currentIndex < steps.length - 1 ? steps[currentIndex + 1] : null
    }

    const handleComplete = () => {
        setStepCompleting(true)

        setTimeout(() => {
            const nextStep = getNextStep()
            if (nextStep) {
                setCurrentStep(Number(nextStep.id))
            }
            setStepCompleting(false)
        }, 1500)
    }

    const handleStepComplete = async (isComplete: boolean) => {
        if (isComplete) {
            try {
                await completeStep({
                    zohoRecordId: recordId,
                    stepId: currentStep
                });

                const currentStepId = String(currentStep);

                setCompletedSteps(prevCompletedSteps => {
                    const newCompletedSteps = new Set(prevCompletedSteps);
                    newCompletedSteps.add(currentStepId);
                    return newCompletedSteps;
                });

                handleComplete();
            } catch (error) {
                console.error('Error completing step:', error);
                handleComplete();
            }
        }
    }

    useEffect(() => {
        const currentStepId = String(currentStep);

        if (completedSteps && completedSteps.has(currentStepId)) {
            const nextStep = getNextStep();
            if (nextStep) {
                setTimeout(() => {
                    setCurrentStep(Number(nextStep.id));
                }, 300);
            }
        }
    }, [currentStep, completedSteps, setCurrentStep, getNextStep, steps]);

    const currentStepObject = getCurrentStepObject()

    // Check if all steps are completed
    const allStepsCompleted = steps.length > 0 && completedSteps.size === steps.length;

    if (allStepsCompleted) {
        const handleDownloadReceipt = async () => {
            try {
                const data = await downloadReceipt(recordId);
                if (data) {
                    window.open(data.data, '_blank');
                } else {
                    console.error('Could not download payment receipt. Please contact support.');
                }
            } catch (err) {
                console.error('Error downloading payment receipt:', err);
            }
        };
        return (
            <div className="w-full mx-auto space-y-4 sm:space-y-8 px-4 sm:px-0">
                <Card className="w-full bg-white border-gray-300 overflow-hidden">
                    <CardHeader className="bg-well-gold w-full">
                        <CardTitle className="text-center text-[#1A1A1A] font-bold text-lg sm:text-xl">
                            Onboarding Complete
                        </CardTitle>
                    </CardHeader>
                    <CardContent className="p-4 sm:p-6 min-h-[300px] sm:min-h-[400px] flex items-center justify-center bg-white w-full">
                        <div className="text-center w-full">
                            <div className="bg-well-gold rounded-xl p-4 sm:p-12 max-w-md mx-auto border-2">
                                <p className="text-xl sm:text-2xl font-bold mb-3 sm:mb-4 text-[#1A1A1A]">Onboarding Complete!</p>
                                <p className="text-base sm:text-lg text-[#1A1A1A]">Thank you for completing your onboarding. You're all set, and we're excited to start working with you!</p>

                                {isStripePayment && (
                                    <button
                                        className="mt-6 sm:mt-8 px-4 sm:px-6 py-2 sm:py-3 text-sm sm:text-base font-semibold shadow transition-colors text-[#1A1A1A]"
                                        style={{ backgroundColor: '#1A1A1A', border: '1px solid #1A1A1A', color: '#F8F5F0', borderRadius: 0 }}
                                        onClick={handleDownloadReceipt}
                                    >
                                        Download Payment Receipt
                                    </button>
                                )}

                            </div>
                        </div>
                    </CardContent>
                </Card>
            </div>
        )
    }

    // No steps for this client (all Zoho flags off), or an unexpected step mismatch
    if (!currentStepObject) {
        return (
            <div className="w-full mx-auto space-y-4 sm:space-y-8 px-4 sm:px-0">
                <Card className="w-full bg-white border-gray-300 overflow-hidden">
                    <CardHeader className="bg-well-gold w-full">
                        <CardTitle className="text-center text-[#1A1A1A] font-bold text-lg sm:text-xl">
                            Nothing to Do Right Now
                        </CardTitle>
                    </CardHeader>
                    <CardContent className="p-4 sm:p-6 min-h-[300px] sm:min-h-[400px] flex items-center justify-center bg-white w-full">
                        <div className="text-center w-full">
                            <div className="bg-well-gold rounded-xl p-4 sm:p-12 max-w-md mx-auto border-2">
                                <p className="text-base sm:text-lg text-[#1A1A1A]">
                                    There are no onboarding steps for you right now. If you think this is a mistake, please{' '}
                                    <a href="mailto:info@emailthewell.com" className="underline font-semibold">contact us</a>.
                                </p>
                            </div>
                        </div>
                    </CardContent>
                </Card>
            </div>
        )
    }

    return (
        <div className="w-full mx-auto space-y-8">
            <Card className="w-full bg-white border-gray-300 overflow-hidden">
                <CardHeader className="bg-well-gold w-full">
                    <CardTitle className="text-center text-[#1A1A1A] font-bold text-xl">
                        {currentStepObject.title}
                    </CardTitle>
                </CardHeader>
                <CardContent className={`p-6 ${currentStepObject.type === 'meeting' ? 'min-h-[850px]' : 'min-h-[400px]'} flex items-center justify-center bg-white w-full`}>

                    {/* Agreement Step */}
                    {currentStepObject.type === 'agreement' && !stepCompleting && pandaDocMode && (
                        <PandaDocSigning
                            handleStepComplete={handleStepComplete}
                        />
                    )}

                    {currentStepObject.type === 'agreement' && !stepCompleting && !pandaDocMode && (
                        <div className="text-center py-16">
                            <div className="bg-gray-800 border-2 border-dashed border-gray-600 rounded-xl p-12 max-w-md mx-auto">
                                <p className="text-lg text-gray-300">Loading document...</p>
                                <p className="text-sm text-gray-400 mt-2">Please wait while we load your agreement</p>
                            </div>
                        </div>
                    )}

                    {/* Payment Step */}
                    {currentStepObject.type === 'payment' && !stepCompleting && (
                        <StripeCheckout
                            handleStepComplete={handleStepComplete}
                        />
                    )}

                    {/* Meeting Step */}
                    {currentStepObject.type === 'meeting' && !stepCompleting && (
                        <CalendlyBooking handleStepComplete={handleStepComplete} recordId={recordId} />
                    )}
                </CardContent>
            </Card>
        </div>
    )
}

export default OnboardingForm
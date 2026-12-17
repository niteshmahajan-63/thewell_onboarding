import React from 'react'
import { useOnboardingContext } from '../contexts/OnboardingContext'
import OnboardingHeader from './OnboardingHeader'
// import DemoStepSelector from './DemoStepSelector'
import StepIndicator from './StepIndicator'
import OnboardingForm from './OnboardingForm'
import Expired from './Expired'
import NextAction from './NextAction'
import { AlertTriangle, Mail, RefreshCw } from 'lucide-react'

const OnboardingContent: React.FC = () => {
	const {
		currentStep,
		setCurrentStep,
		completedSteps,
		setCompletedSteps,
		pandaDocMode,
		isLoading,
		error,
		onboardingConfig,
		steps,
		recordId,
		deactivatedLink,
		nextAction,
		isStripePayment,
		loadOnboardingData
	} = useOnboardingContext()

	if (isLoading) {
		return (
			<div className="flex justify-center items-center py-16">
				<div className="flex items-center space-x-3">
					<div className="w-6 h-6 border-2 border-well-gold border-t-transparent rounded-full animate-spin"></div>
					<span className="text-gray-300">Loading onboarding data...</span>
				</div>
			</div>
		)
	}

	if (deactivatedLink === "true") {
		return (
			<Expired />
		)
	}

	if (error) {
		return (
			<div className="flex justify-center px-4 py-10 sm:py-16">
				<div className="w-full max-w-lg bg-well-card border border-well-gold/30 rounded-xl p-6 sm:p-10 text-center shadow-lg">
					<div className="mx-auto mb-5 flex h-14 w-14 items-center justify-center rounded-full border border-well-gold/40 bg-well-gold/10">
						<AlertTriangle className="h-7 w-7 text-well-gold" />
					</div>
					<h2 className="text-xl sm:text-2xl font-semibold text-well-ivory mb-3">
						We couldn&rsquo;t load your onboarding
					</h2>
					<p className="text-well-dim-ivory text-sm sm:text-base mb-8 leading-relaxed">
						Something went wrong on our end while preparing your onboarding details.
						Please try again in a moment. If the problem continues, contact <strong>The Well</strong> and we&rsquo;ll sort it out.
					</p>
					<div className="flex flex-col sm:flex-row gap-3 justify-center">
						<button
							type="button"
							onClick={() => loadOnboardingData()}
							className="inline-flex items-center justify-center gap-2 px-6 py-3 bg-well-gold text-well-charcoal font-semibold text-sm sm:text-base hover:bg-well-gold-dim transition-colors"
						>
							<RefreshCw className="h-4 w-4" />
							Try Again
						</button>
						<a
							href="mailto:info@emailthewell.com"
							className="inline-flex items-center justify-center gap-2 px-6 py-3 border border-well-gold text-well-gold font-semibold text-sm sm:text-base hover:bg-well-gold/10 transition-colors"
						>
							<Mail className="h-4 w-4" />
							Contact Us
						</a>
					</div>
					<p className="mt-6 text-xs text-well-attr-grey break-words">Error: {error}</p>
				</div>
			</div>
		)
	}

	if (!onboardingConfig) {
		return (
			<div className="bg-yellow-900 border border-yellow-700 rounded-lg p-4 text-center">
				<p className="text-yellow-300">No onboarding configuration found</p>
			</div>
		)
	}

	// const allStepsCompleted = steps.length > 0 && completedSteps.size === steps.length;
	return (
		<div className="space-y-8">
			<OnboardingHeader />
			{/* {!allStepsCompleted && (
				<DemoStepSelector 
					steps={steps} 
					currentStep={currentStep}
					setCurrentStep={setCurrentStep}
				/>
			)} */}
			{steps.length > 0 && (
				<StepIndicator
					steps={steps}
					currentStep={currentStep}
					completedSteps={completedSteps}
				/>
			)}
			{nextAction ? <NextAction /> : (
				<OnboardingForm
					currentStep={currentStep}
					steps={steps}
					setCurrentStep={setCurrentStep}
					pandaDocMode={pandaDocMode}
					recordId={recordId}
					completedSteps={completedSteps}
					setCompletedSteps={setCompletedSteps}
					isStripePayment={isStripePayment}
				/>
			)}
		</div>
	)
}

export default OnboardingContent
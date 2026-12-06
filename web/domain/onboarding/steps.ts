export const ONBOARDING_STEPS = ['welcome', 'license', 'privacy', 'library'] as const;
export type OnboardingStep = (typeof ONBOARDING_STEPS)[number];

export interface OnboardingState {
  licenseAgreed?: boolean;
  libraryPath?: string | null;
}

export function canAdvance(step: string, state: OnboardingState): boolean {
  switch (step) {
    case 'license': return state.licenseAgreed === true;
    case 'library': return !!state.libraryPath;
    default: return true;
  }
}

export function nextStep(step: string): OnboardingStep | null {
  const i = ONBOARDING_STEPS.indexOf(step as OnboardingStep);
  return i >= 0 && i < ONBOARDING_STEPS.length - 1 ? ONBOARDING_STEPS[i + 1]! : null;
}

export function prevStep(step: string): OnboardingStep | null {
  const i = ONBOARDING_STEPS.indexOf(step as OnboardingStep);
  return i > 0 ? ONBOARDING_STEPS[i - 1]! : null;
}

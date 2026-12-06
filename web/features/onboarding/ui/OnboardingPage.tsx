import { useState, useCallback } from 'react';
import licenseText from '@root/LICENSE?raw';
import logoUrl from '@assets/logo.svg';
import { Button } from '@/ui/components/index';
import { canAdvance, nextStep, prevStep, ONBOARDING_STEPS, type OnboardingStep } from '@/domain/onboarding/steps';
import { getBackbone } from '@/app/instance';
import { reportError } from '@/platform/error-bus';

const STEP_LABELS: Record<string, string> = {
  welcome: 'Welcome', license: 'License', privacy: 'Privacy', library: 'Library',
};

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** `err.message || fallback` without assuming the rejection is an Error. */
function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'object' && error !== null && 'message' in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string') return message;
  }
  return '';
}

export default function OnboardingPage({ onDone }: { onDone?: () => void }) {
  const [step, setStep] = useState<OnboardingStep>('welcome');
  const [licenseAgreed, setLicenseAgreed] = useState<boolean>(false);
  const [libraryPath, setLibraryPath] = useState<string>('');
  const [choosing, setChoosing] = useState<boolean>(false);
  const [error, setError] = useState<string>('');

  // Persistence note: setSetting() rejects library_dir from the renderer
  // (bridge.mm — it is the trust anchor for the file-read boundary), so the
  // chosen path is persisted by selectLibraryDir itself: the native handler
  // stores it via fpdb::setSetting(@"library_dir", dir) before resolving.
  // handleFinish must therefore only run after a successful selection (the
  // Finish button is disabled until then; this guard is defense in depth).
  const handleChooseLibrary = useCallback(async () => {
    if (choosing) return;
    setChoosing(true);
    setError('');
    try {
      // Native replies { canceled, path, libraryDir }; only libraryDir matters.
      const res = asRecord(await getBackbone().client.invoke('selectLibraryDir'));
      if (res && !res['canceled'] && typeof res['libraryDir'] === 'string') {
        setLibraryPath(res['libraryDir']);
      }
    } catch (err) {
      reportError(err, 'Choose library folder', { method: 'selectLibraryDir' });
      setError(messageOf(err) || 'Failed to select directory');
    } finally {
      setChoosing(false);
    }
  }, [choosing]);

  const handleFinish = useCallback(() => {
    if (!libraryPath) {
      setError('Choose a library folder to finish setup');
      return;
    }
    onDone?.();
  }, [libraryPath, onDone]);

  const state = { licenseAgreed, libraryPath };
  const stepIndex = ONBOARDING_STEPS.indexOf(step);

  return (
    <div className="onboarding">
      <div className="onboarding-steps">
        {ONBOARDING_STEPS.map((s) => (
          <div key={s} className={`ob-step${s === step ? ' ob-step--active' : ''}`}>
            <span className="ob-dot" />
            <span className="ob-label">{STEP_LABELS[s]}</span>
          </div>
        ))}
      </div>

      <div className="onboarding-content">
        {step === 'welcome' && (
          <>
            <div className="ob-welcome-logo">
              <span className="brand-tile"><img src={logoUrl} width={48} height={48} alt="" /></span>
            </div>
            <h1 className="ob-title">Welcome to FreePlayer</h1>
            <p className="ob-subtitle">Your music stays on your disk. No account, no tracking.</p>
            <div className="ob-features">
              <div className="ob-feature">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>
                <div><b>Local library</b><span>Import with your own folder structure</span></div>
              </div>
              <div className="ob-feature">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"><path d="M3 3v18h18"/><path d="M7 15l4-6 4 3 5-7"/></svg>
                <div><b>Listening stats</b><span>Play history stays in a local database</span></div>
              </div>
              <div className="ob-feature">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M12 8v8M8 12h8"/></svg>
                <div><b>Extensible</b><span>Plugins for lyrics, covers and more</span></div>
              </div>
            </div>
          </>
        )}

        {step === 'license' && (
          <>
            <h1 className="ob-title">License</h1>
            <p className="ob-subtitle">FreePlayer is free software under the GNU GPL v3 or later.</p>
            <div className="ob-license mono">{licenseText}</div>
            <label className="ob-agree">
              <input type="checkbox" checked={licenseAgreed} onChange={(e) => setLicenseAgreed(e.target.checked)} />
              <span>I have read and agree to the license</span>
            </label>
          </>
        )}

        {step === 'privacy' && (
          <>
            <h1 className="ob-title">Your privacy</h1>
            <p className="ob-subtitle">FreePlayer is designed to stay on your machine.</p>
            <div className="ob-feature">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>
              <div><b>Fully offline by default</b><span>No account, no telemetry, no network access unless you opt in</span></div>
            </div>
            <div className="ob-feature">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"><circle cx="12" cy="12" r="10"/><path d="M2 12h20M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>
              <div><b>Optional online metadata</b><span>When Auto-Fetch is on, playing a track missing lyrics or artwork sends its title, artist and album to LRCLIB (lyrics) and iTunes (artwork). You can turn this off anytime in Settings.</span></div>
            </div>
          </>
        )}

        {step === 'library' && (
          <>
            <h1 className="ob-title">Choose your library</h1>
            <p className="ob-subtitle">All imported music is stored here, organized by Artist / Album.</p>
            <div className="ob-library-box">
              {libraryPath ? (
                <>
                  <span className="ob-library-label">Library folder</span>
                  <span className="ob-library-path mono">{libraryPath}</span>
                </>
              ) : (
                <span className="ob-library-empty">No library folder selected yet</span>
              )}
            </div>
            {error && <p className="ob-error">{error}</p>}
            <Button variant="secondary" onClick={handleChooseLibrary} disabled={choosing}>
              {choosing ? 'Choosing…' : libraryPath ? 'Change…' : 'Choose Folder…'}
            </Button>
          </>
        )}
      </div>

      <div className="onboarding-footer">
        {stepIndex > 0 && (
          <Button variant="secondary" onClick={() => setStep(prevStep(step) ?? step)}>Back</Button>
        )}
        {step === 'library' ? (
          <Button variant="primary" disabled={!canAdvance(step, state)} onClick={handleFinish}>
            Finish
          </Button>
        ) : (
          <Button variant="primary" disabled={!canAdvance(step, state)} onClick={() => setStep(nextStep(step) ?? step)}>
            Continue
          </Button>
        )}
      </div>
    </div>
  );
}

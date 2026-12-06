// Appearance: Classic / Unified layout (defaults to Unified). Settings writes
// broadcast `fp-appearance-changed` so the switch applies without a restart.
// Extracted verbatim from App.tsx.
import { useEffect } from 'react';
import { settings } from '@/platform/settings';
import { SETTING_KEYS } from '@/domain/settings/model';

export function useAppearance(): void {
  useEffect(() => {
    const applyAppearance = () => {
      settings.get(SETTING_KEYS.uiMode)
        .then((mode) => {
          // missing setting → Unified (the current look)
          document.documentElement.classList.toggle('ui-mode-unified', mode !== 'classic');
        })
        .catch(() => {});
    };
    applyAppearance();
    window.addEventListener('fp-appearance-changed', applyAppearance);
    return () => window.removeEventListener('fp-appearance-changed', applyAppearance);
  }, []);
}

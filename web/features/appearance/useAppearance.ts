// Appearance: Classic / Unified layout (defaults to Unified). Settings writes
// broadcast `fp-appearance-changed` so the switch applies without a restart.
// Extracted verbatim from App.tsx.
import { useEffect } from 'react';
import * as client from '@/core/client';
import { KEYS } from '@/core/settings';

export function useAppearance(): void {
  useEffect(() => {
    const applyAppearance = () => {
      client.settings.get(KEYS.uiMode)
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

import { Button } from '@/ui/components/index';
import logoUrl from '@assets/logo.svg';
import type { LegalDocument } from './settingsTypes';

// Injected at build time by vite.config.ts (define): <pkg.version> on tag
// builds, <pkg.version>-<git-hash> otherwise — matches the native bundles.
const version = __APP_VERSION__;

export interface AboutSettingsProps {
  onOpenLegal: (which: LegalDocument) => void;
}

/**
 * About / Legal — GPL §0 requires an interactive interface to display the
 * copyright, no-warranty statement and how to view the license.
 */
export default function AboutSettings({ onOpenLegal }: AboutSettingsProps) {
  return (
    <div className="settings-section">
      <div className="section-header">
        <h3 className="section-title">About</h3>
      </div>

      <div className="about-info">
        <div className="about-brand"><span className="brand-tile"><img src={logoUrl} width={56} height={56} alt="" /></span></div>
        <div className="about-row"><span className="about-label">FreePlayer</span><span className="about-value">v{version}</span></div>
        <div className="about-row"><span className="about-label">License</span><span className="about-value">GPL-3.0-or-later</span></div>
        <p className="about-statement">
          Copyright (C) 2026 zprolab.
          FreePlayer is free software: you can redistribute it and/or modify it under
          the terms of the GNU General Public License as published by the Free Software
          Foundation, either version 3 of the License, or (at your option) any later version.
          This program is distributed in the hope that it will be useful, but
          <strong> WITHOUT ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
          or FITNESS FOR A PARTICULAR PURPOSE</strong>.
        </p>
      </div>

      <div className="about-actions">
        <Button variant="secondary" onClick={() => onOpenLegal('license')}>
          View License
        </Button>
        <Button variant="secondary" onClick={() => onOpenLegal('notices')}>
          Third-Party Notices
        </Button>
      </div>
    </div>
  );
}

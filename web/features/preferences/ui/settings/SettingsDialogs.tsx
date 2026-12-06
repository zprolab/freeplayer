import { useRef } from 'react';
import { Button } from '@/ui/components/index';
import { useOverlayGuard } from '@/ui/overlay-stack';
import type { LegalDocument } from './settingsTypes';

export interface SettingsDialogsProps {
  legalModal: LegalDocument | null;
  legalText: string;
  resetConfirmOpen: boolean;
  onCloseLegal: () => void;
  onCloseReset: () => void;
  onReset: () => void;
}

/**
 * The two hand-rolled confirm overlays of the Settings page: the legal text
 * viewer and the reset-database confirmation.
 *
 * The dialogs keep their own refs because useOverlayGuard needs the mounted
 * element to trap focus and mark it aria-modal; the page keeps the open state
 * and the handlers. This component must be rendered unconditionally so the
 * guards are mounted before a dialog opens.
 */
export default function SettingsDialogs({
  legalModal,
  legalText,
  resetConfirmOpen,
  onCloseLegal,
  onCloseReset,
  onReset,
}: SettingsDialogsProps) {
  const legalDialogRef = useRef<HTMLDivElement | null>(null);
  const resetDialogRef = useRef<HTMLDivElement | null>(null);
  useOverlayGuard(legalModal !== null, onCloseLegal, legalDialogRef);
  useOverlayGuard(resetConfirmOpen, onCloseReset, resetDialogRef);

  return (
    <>
      {/* Legal text dialog */}
      {legalModal && (
        <div className="confirm-overlay" onClick={onCloseLegal}>
          <div ref={legalDialogRef} className="confirm-dialog" onClick={(e) => e.stopPropagation()}>
            <h3 className="confirm-title">
              {legalModal === 'license' ? 'GNU General Public License v3' : 'Third-Party Notices'}
            </h3>
            <pre className="legal-text">{legalText}</pre>
            <div className="confirm-actions">
              <Button variant="secondary" onClick={onCloseLegal}>
                Close
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* Reset Confirmation Dialog */}
      {resetConfirmOpen && (
        <div className="confirm-overlay" onClick={onCloseReset}>
          <div ref={resetDialogRef} className="confirm-dialog" onClick={(e) => e.stopPropagation()}>
            <h3 className="confirm-title">Reset Database</h3>
            <p className="confirm-message">
              This will permanently delete all tracks, play history, and playlists from the database.
              Your music files and settings on disk will not be touched.
              <br /><br />
              This action cannot be undone.
            </p>
            <div className="confirm-actions">
              <Button variant="secondary" onClick={onCloseReset}>
                Cancel
              </Button>
              <Button variant="primary" onClick={onReset}>
                Reset Everything
              </Button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

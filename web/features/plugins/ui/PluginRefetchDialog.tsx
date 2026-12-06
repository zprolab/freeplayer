// Confirmation shown before "Refetch All" overwrites existing lyrics/covers/
// metadata for every track. Same overlay markup/classes and wording as the
// page's original dialog; it owns the overlay guard (Escape/focus/scroll lock).

import { useRef } from 'react';
import { Button } from '@/ui/components/index';
import { useOverlayGuard } from '@/ui/overlay-stack';
import { backfillWords } from './pluginPageHelpers';
import type { BackfillKind } from './pluginPageTypes';

export interface PluginRefetchDialogProps {
  kind: BackfillKind;
  trackCount: number;
  onCancel: () => void;
  onConfirm: () => void;
}

export default function PluginRefetchDialog({
  kind, trackCount, onCancel, onConfirm,
}: PluginRefetchDialogProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useOverlayGuard(true, onCancel, dialogRef);
  return (
    <div className="confirm-overlay" onClick={onCancel}>
      <div ref={dialogRef} className="confirm-dialog" onClick={(e) => e.stopPropagation()}>
        <h3 className="confirm-title">Refetch all {backfillWords(kind).plural}?</h3>
        <p className="confirm-message">
          This re-downloads {backfillWords(kind).plural} for all {trackCount} tracks and overwrites existing data — including lyrics or covers you associated manually.
        </p>
        <div className="confirm-actions">
          <Button variant="secondary" onClick={onCancel}>Cancel</Button>
          <Button variant="primary" onClick={onConfirm}>Refetch All</Button>
        </div>
      </div>
    </div>
  );
}

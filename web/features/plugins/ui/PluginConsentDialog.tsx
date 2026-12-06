// Consent overlay shown the first time a plugin is enabled (or while editing
// permissions of a never-enabled plugin). The dialog markup/classes and text
// are the page's original ones; the overlay guard travels with the dialog so
// Escape/focus trapping/body scroll locking behave exactly as before.

import { useRef, type Dispatch, type SetStateAction } from 'react';
import { Button } from '@/ui/components/index';
import { nextGrantSet } from '@/plugins/permissions';
import { useOverlayGuard } from '@/ui/overlay-stack';
import { permDesc } from './pluginPageHelpers';
import type { PluginRecord } from './pluginPageTypes';

export interface PluginConsentDialogProps {
  plugin: PluginRecord;
  grants: string[];
  onGrantsChange: Dispatch<SetStateAction<string[]>>;
  onCancel: () => void;
  onConfirm: () => void;
}

export default function PluginConsentDialog({
  plugin, grants, onGrantsChange, onCancel, onConfirm,
}: PluginConsentDialogProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useOverlayGuard(true, onCancel, dialogRef);
  return (
    <div className="confirm-overlay" onClick={onCancel}>
      <div ref={dialogRef} className="confirm-dialog" onClick={(e) => e.stopPropagation()}>
        <h3 className="confirm-title">Enable “{plugin.manifest.name}”?</h3>
        <p className="confirm-message">{plugin.id} v{plugin.manifest.version} requests the following permissions — read-only grants are pre-checked by default (http is off by default: it can reach external services)</p>
        <div className="perm-list">
          {(plugin.manifest.permissions || []).map((perm) => (
            <label key={perm} className="perm-item">
              <input
                type="checkbox"
                checked={grants.includes(perm)}
                onChange={(e) => onGrantsChange((current) => nextGrantSet(current, perm, e.target.checked))}
              />
              <span className="perm-name">{perm}</span>
              <span className="perm-desc">{permDesc(perm)}</span>
            </label>
          ))}
        </div>
        <div className="confirm-actions">
          <Button variant="secondary" onClick={onCancel}>Cancel</Button>
          <Button variant="primary" onClick={onConfirm}>Enable with selection</Button>
        </div>
      </div>
    </div>
  );
}

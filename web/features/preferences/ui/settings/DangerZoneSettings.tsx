import { Button } from '@/ui/components/index';

export interface DangerZoneSettingsProps {
  onRequestReset: () => void;
}

/** Danger Zone: irreversible maintenance actions. */
export default function DangerZoneSettings({ onRequestReset }: DangerZoneSettingsProps) {
  return (
    <div className="settings-section settings-section--danger">
      <div className="section-header">
        <h3 className="section-title section-title--danger">Danger Zone</h3>
        <p className="section-desc">Irreversible actions. Proceed with caution.</p>
      </div>

      <div className="danger-row">
        <div className="danger-info">
          <span className="danger-label">Reset Database</span>
          <span className="danger-hint">
            Remove all tracks, play history, and playlists. Files on disk are not affected.
          </span>
        </div>
        <Button variant="danger" onClick={onRequestReset}>
          Reset...
        </Button>
      </div>
    </div>
  );
}

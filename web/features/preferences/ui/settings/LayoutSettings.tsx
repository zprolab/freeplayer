import { ToggleSwitch } from '@/ui/components/index';

export interface LayoutSettingsProps {
  uiMode: string;
  settingsLoaded: boolean;
  onUnifiedLayoutChange: (unified: boolean) => void;
}

/** Layout — how the top bar relates to the sidebar (unified frame vs classic). */
export default function LayoutSettings({
  uiMode,
  settingsLoaded,
  onUnifiedLayoutChange,
}: LayoutSettingsProps) {
  return (
    <div className="settings-section">
      <div className="section-header">
        <h3 className="section-title">Layout</h3>
        <p className="section-desc">How the top bar relates to the sidebar.</p>
      </div>

      <div className="playback-row">
        <div className="playback-label-group">
          <span className="playback-label">Unified Layout</span>
          <span className="playback-hint">Sidebar and top bar merge into one seamless dark frame with a rounded content card</span>
        </div>
        <ToggleSwitch
          checked={uiMode === 'unified'}
          disabled={settingsLoaded === false}
          onChange={onUnifiedLayoutChange}
          label="Unified Layout"
        />
      </div>
    </div>
  );
}

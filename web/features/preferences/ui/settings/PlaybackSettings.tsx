import { ToggleSwitch, SegmentedControl } from '@/ui/components/index';
import type { QualityTierOption, TraySettings } from './settingsTypes';

export interface PlaybackSettingsProps {
  defaultVolume: number;
  onDefaultVolumeChange: (volume: number) => void;
  defaultVisualizer: string;
  onDefaultVisualizerChange: (mode: string) => void;
  qualityTier?: QualityTierOption | null;
  qualityTiers: QualityTierOption[];
  onQualityChange: (id: string) => void;
  tray: TraySettings;
}

/**
 * Playback defaults (volume, visualizer, analysis quality) plus the tray /
 * launch-at-login toggles that share the same card. All writes and their
 * failure handling stay in the page; this section only renders state.
 */
export default function PlaybackSettings({
  defaultVolume,
  onDefaultVolumeChange,
  defaultVisualizer,
  onDefaultVisualizerChange,
  qualityTier,
  qualityTiers,
  onQualityChange,
  tray,
}: PlaybackSettingsProps) {
  const qualityDetail = qualityTier?.detail;
  const {
    settingsLoaded,
    trayEnabled,
    trayNotify,
    startOnBoot,
    startHidden,
    settingsError,
    changeTrayEnabled,
    changeTrayNotify,
    changeStartOnBoot,
    changeStartHidden,
  } = tray;

  return (
    <div className="settings-section">
      <div className="section-header">
        <h3 className="section-title">Playback</h3>
        <p className="section-desc">Default playback preferences.</p>
      </div>

      <div className="playback-row">
        <div className="playback-label-group">
          <span className="playback-label">Default Volume</span>
          <span className="playback-hint">Set the starting volume for playback</span>
        </div>
        <div className="volume-setting">
          <input
            type="range"
            min="0"
            max="100"
            value={Math.round(defaultVolume * 100)}
            onChange={(e) => onDefaultVolumeChange(Number(e.target.value) / 100)}
          />
          <span className="volume-value">{Math.round(defaultVolume * 100)}%</span>
        </div>
      </div>

      <div className="playback-row">
        <div className="playback-label-group">
          <span className="playback-label">Default Visualizer</span>
          <span className="playback-hint">Visualization shown on Now Playing view</span>
        </div>
        <SegmentedControl
          options={[
            { value: 'waveform', label: 'Waveform' },
            { value: 'spectrogram', label: 'Spectrogram' },
            { value: 'off', label: 'Off' },
          ]}
          value={defaultVisualizer}
          onChange={onDefaultVisualizerChange}
          disabled={settingsLoaded === false}
        />
      </div>

      <div className="playback-row">
        <div className="playback-label-group">
          <span className="playback-label">Analysis Quality</span>
          {/* Deliberately short: the row is a single flex line, so a long
              sentence would push the control out of the card. The per-tier
              trade-off (window size vs bin width) is on each button's title. */}
          <span className="playback-hint">
            Bass detail vs. transient response{qualityDetail ? ` · ${qualityDetail}` : ''}
          </span>
        </div>
        <SegmentedControl
          options={qualityTiers.map((t) => ({ value: t.id, label: t.label, title: t.hint }))}
          value={qualityTier?.id ?? ''}
          onChange={onQualityChange}
          disabled={settingsLoaded === false}
        />
      </div>

      <div className="playback-row">
        <div className="playback-label-group">
          <span className="playback-label">Close to Tray</span>
          <span className="playback-hint">Minimize to system tray instead of quitting when closing the window</span>
        </div>
        <ToggleSwitch
          checked={trayEnabled}
          disabled={!settingsLoaded}
          onChange={changeTrayEnabled}
          label="Close to Tray"
        />
      </div>

      {settingsError && (
        <div className="settings-error" role="alert">{settingsError}</div>
      )}

      {trayEnabled && (
        <>
          <div className="playback-row">
            <div className="playback-label-group">
              <span className="playback-label">Tray Notification</span>
              <span className="playback-hint">Show a notification when the app is minimized to the system tray</span>
            </div>
            <ToggleSwitch
              checked={trayNotify}
              disabled={!settingsLoaded}
              onChange={changeTrayNotify}
              label="Tray Notification"
            />
          </div>

          <div className="playback-row">
            <div className="playback-label-group">
              <span className="playback-label">Launch at Login</span>
              <span className="playback-hint">Automatically start FreePlayer when you log in</span>
            </div>
            <ToggleSwitch
              checked={startOnBoot}
              disabled={!settingsLoaded}
              onChange={changeStartOnBoot}
              label="Launch at Login"
            />
          </div>

          {startOnBoot && (
            <div className="playback-row">
              <div className="playback-label-group">
                <span className="playback-label">Launch at Login Hidden</span>
                <span className="playback-hint">Start in the tray without a window when launched at login</span>
              </div>
              <ToggleSwitch
                checked={startHidden}
                disabled={!settingsLoaded}
                onChange={changeStartHidden}
                label="Launch at Login Hidden"
              />
            </div>
          )}
        </>
      )}
    </div>
  );
}

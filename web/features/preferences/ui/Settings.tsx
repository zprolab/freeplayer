import { useState, useEffect, useRef, memo } from 'react';
import { ToggleSwitch, SegmentedControl } from '@/ui/components/index';
import { useTraySettings } from '@/features/preferences/useTraySettings';
import { Button } from '@/ui/components/index';
import { useOverlayGuard } from '@/ui/overlay-stack';
import { applyMonoFont } from '@/utils/fonts';
import logoUrl from '@assets/logo.svg';
import licenseText from '@root/LICENSE?raw';
import noticesText from '@root/THIRD-PARTY-NOTICES.txt?raw';
import * as client from '@/core/client';
import { KEYS } from '@/core/settings';
import { TARGET_MIN_DB, TARGET_MAX_DB, TARGET_STEP_DB, formatLufs } from '@/features/playback/loudness';

// Injected at build time by vite.config.ts (define): <pkg.version> on tag
// builds, <pkg.version>-<git-hash> otherwise — matches the native bundles.
const version = __APP_VERSION__;

const MONO_FONTS = [
  { value: '', label: 'System default' },
  { value: 'JetBrains Mono', label: 'JetBrains Mono' },
  { value: 'Fira Code', label: 'Fira Code' },
  { value: 'SF Mono', label: 'SF Mono' },
  { value: 'Menlo', label: 'Menlo' },
  { value: 'Monaco', label: 'Monaco' },
  { value: 'Cascadia Code', label: 'Cascadia Code' },
  { value: 'Consolas', label: 'Consolas' },
];

/** One analysis-quality tier as the Settings control renders it. */
export interface QualityTierOption {
  id: string;
  label: string;
  hint: string;
  detail: string;
}

/** The live dynamic-volume object App memoizes and hands to this page. */
export interface LoudnessSettings {
  loaded: boolean;
  enabled: boolean;
  targetDb: number;
  status?: { total?: number; measured?: number; pending?: number; failed?: number } | null;
  percent?: number;
  analyzing: boolean;
  error?: string | null;
  onChangeEnabled: (enabled: boolean) => void;
  onChangeTarget: (targetDb: number) => void;
  onScanNow: () => void;
}

export interface SettingsProps {
  importMode: string;
  onImportModeChange: (mode: string) => void;
  libraryDir: string;
  onLibraryDirChange: (dir: string) => void;
  defaultVolume: number;
  onDefaultVolumeChange: (volume: number) => void;
  defaultVisualizer: string;
  onDefaultVisualizerChange: (mode: string) => void;
  qualityTier?: QualityTierOption | null;
  qualityTiers: QualityTierOption[];
  onQualityChange: (id: string) => void;
  onResetDatabase: () => void;
  // Dynamic volume: settings, coverage counters and the sweep controls. The
  // object is memoized by App, so this section re-renders only when one of its
  // values changes — not on every playback timer tick.
  loudness?: LoudnessSettings | null;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

const Settings = memo(function Settings({
  importMode,
  onImportModeChange,
  libraryDir,
  onLibraryDirChange,
  defaultVolume,
  onDefaultVolumeChange,
  defaultVisualizer,
  onDefaultVisualizerChange,
  qualityTier,
  qualityTiers,
  onQualityChange,
  onResetDatabase,
  loudness,
}: SettingsProps) {
  const [showResetConfirm, setShowResetConfirm] = useState(false);
  const qualityDetail = qualityTier?.detail;
  const [monoFont, setMonoFont] = useState('');
  const [uiMode, setUiMode] = useState('unified');
  const [platform, setPlatform] = useState('macos');
  const [legalModal, setLegalModal] = useState<'license' | 'notices' | null>(null);
  const [legalText, setLegalText] = useState<string>('');
  const legalDialogRef = useRef<HTMLDivElement | null>(null);
  const resetDialogRef = useRef<HTMLDivElement | null>(null);
  useOverlayGuard(legalModal !== null, () => setLegalModal(null), legalDialogRef);
  useOverlayGuard(showResetConfirm, () => setShowResetConfirm(false), resetDialogRef);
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
  } = useTraySettings();

  // One sentence for the Analysis row: where the sweep is, in the user's terms.
  const loudnessStatusText = (() => {
    if (!loudness) return '';
    if (!loudness.loaded) return 'Reading library…';
    const total = Number(loudness.status?.total) || 0;
    const measured = Number(loudness.status?.measured) || 0;
    const pending = Number(loudness.status?.pending) || 0;
    const failed = Number(loudness.status?.failed) || 0;
    if (total === 0) return 'No tracks to measure yet';
    if (loudness.analyzing) return `Analyzing — ${measured} of ${total} tracks measured`;
    if (pending === 0) {
      // "Nothing pending" is not the same as "everything measured": files the
      // decoder rejects stay unmeasured and must not be advertised as done.
      return failed > 0
        ? `${measured} of ${total} tracks measured · ${failed} could not be analyzed`
        : `All ${total} tracks measured`;
    }
    return `${measured} of ${total} tracks measured`;
  })();

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      client.settings.get(KEYS.monoFont),
      client.settings.get(KEYS.uiMode),
      client.shell.platform(),
    ])
      .then(([font, mode, plat]) => {
        if (cancelled) return;
        setMonoFont(typeof font === 'string' ? font : '');
        setUiMode(mode === 'classic' ? 'classic' : 'unified');
        setPlatform(plat === 'ios' ? 'ios' : 'macos');
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  const handleMonoFontChange = async (value: string): Promise<void> => {
    setMonoFont(value);
    applyMonoFont(value);
    await client.settings.set(KEYS.monoFont, value);
  };

  const openLegal = (which: 'license' | 'notices'): void => {
    setLegalModal(which);
    setLegalText(which === 'license' ? licenseText : noticesText);
  };

  const handleChangeLibraryDir = async () => {
    // Native replies { canceled, path, libraryDir }; only `path` is consumed.
    const result = asRecord(await client.library.selectDirectory());
    if (!result['canceled'] && typeof result['path'] === 'string') {
      await client.settings.set(KEYS.libraryDir, result['path']);
      onLibraryDirChange(result['path']);
    }
  };

  const handleReset = async () => {
    await client.library.reset();
    setShowResetConfirm(false);
    onResetDatabase();
  };

  return (
    <div className="settings">
      {/* Import Mode */}
      <div className="settings-section">
        <div className="section-header">
          <h3 className="section-title">Import Mode</h3>
          <p className="section-desc">
            Choose how files are added to your library when importing music.
          </p>
        </div>

        <div className="import-mode-options">
          <button
            className={`import-mode-card ${importMode === 'copy' ? 'import-mode-card--selected' : ''}`}
            onClick={() => onImportModeChange('copy')}
          >
            <div className="import-mode-radio">
              <div className="import-mode-radio-dot" />
            </div>
            <div>
              <div className="import-mode-label">Copy Files</div>
              <div className="import-mode-hint">Duplicate files into library directory</div>
            </div>
          </button>

          {platform !== 'ios' && (
            <button
              className={`import-mode-card ${importMode === 'symlink' ? 'import-mode-card--selected' : ''}`}
              onClick={() => onImportModeChange('symlink')}
            >
              <div className="import-mode-radio">
                <div className="import-mode-radio-dot" />
              </div>
              <div>
                <div className="import-mode-label">Symlink</div>
                <div className="import-mode-hint">Create symbolic links (saves disk space)</div>
              </div>
            </button>
          )}
        </div>
      </div>

      {/* Library Directory */}
      <div className="settings-section">
        <div className="section-header">
          <h3 className="section-title">Library Directory</h3>
          <p className="section-desc">
            Where your organized music files and symlinks are stored.
          </p>
        </div>

        <div className="library-dir-display">
          <svg className="library-dir-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
            <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>
          </svg>
          {libraryDir ? (
            <span className="library-dir-path">{libraryDir}</span>
          ) : (
            <span className="library-dir-empty">No library directory set</span>
          )}
          {platform !== 'ios' && (
            <Button variant="secondary" onClick={handleChangeLibraryDir} style={{ flexShrink: 0 }}>
              Change...
            </Button>
          )}
        </div>
      </div>

      {/* Playback */}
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

      {/* Loudness — dynamic volume */}
      <div className="settings-section">
        <div className="section-header">
          <h3 className="section-title">Loudness</h3>
          <p className="section-desc">
            Even out level differences between tracks. Each track is measured once,
            then played at the same target loudness.
          </p>
        </div>

        <div className="playback-row">
          <div className="playback-label-group">
            <span className="playback-label">Dynamic Volume</span>
            <span className="playback-hint">
              Match every track to one target level
            </span>
          </div>
          <ToggleSwitch
            checked={!!loudness?.enabled}
            disabled={!loudness?.loaded}
            onChange={loudness?.onChangeEnabled || (() => {})}
            label="Dynamic Volume"
          />
        </div>

        {loudness?.enabled && (
          <>
            <div className="playback-row">
              <div className="playback-label-group">
                <span className="playback-label">Target Level</span>
                <span className="playback-hint">
                  Loudness target; peaks held below −1 dBFS
                </span>
              </div>
              <div className="volume-setting loudness-setting">
                <input
                  type="range"
                  min={TARGET_MIN_DB}
                  max={TARGET_MAX_DB}
                  step={TARGET_STEP_DB}
                  value={loudness.targetDb}
                  onChange={(e) => loudness.onChangeTarget(Number(e.target.value))}
                  aria-label="Target loudness"
                  aria-valuetext={formatLufs(loudness.targetDb)}
                />
                <span className="volume-value loudness-value mono">{formatLufs(loudness.targetDb)}</span>
              </div>
            </div>

            <div className="playback-row">
              <div className="playback-label-group">
                <span className="playback-label">Analysis</span>
                <span className="playback-hint">{loudnessStatusText}</span>
              </div>
              <Button
                variant="secondary"
                onClick={loudness.onScanNow}
                disabled={!loudness.loaded || loudness.analyzing}
              >
                {loudness.analyzing ? 'Analyzing…' : 'Analyze now'}
              </Button>
            </div>
          </>
        )}

        {loudness?.error && (
          <div className="settings-error" role="alert">{loudness.error}</div>
        )}
      </div>

      {/* Appearance */}
      <div className="settings-section">
        <div className="section-header">
          <h3 className="section-title">Appearance</h3>
          <p className="section-desc">UI fonts are resolved from fonts installed on this Mac — nothing is downloaded.</p>
        </div>

        <div className="playback-row">
          <div className="playback-label-group">
            <span className="playback-label">Mono Font</span>
            <span className="playback-hint">Font used for durations, timestamps, and the spectrogram labels</span>
          </div>
          <select
            className="plugin-select"
            value={monoFont}
            onChange={(e) => handleMonoFontChange(e.target.value)}
          >
            {MONO_FONTS.map((f) => (
              <option key={f.value || 'default'} value={f.value}>{f.label}</option>
            ))}
          </select>
        </div>
      </div>

      {/* Layout / Appearance — top-bar framing */}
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
            onChange={(unified) => {
              const v = unified ? 'unified' : 'classic';
              setUiMode(v);
              client.settings.set(KEYS.uiMode, v);
              window.dispatchEvent(new Event('fp-appearance-changed'));
            }}
            label="Unified Layout"
          />
        </div>
      </div>

      {/* About / Legal — GPL §0 requires an interactive interface to display
          the copyright, no-warranty statement and how to view the license. */}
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
          <Button variant="secondary" onClick={() => openLegal('license')}>
            View License
          </Button>
          <Button variant="secondary" onClick={() => openLegal('notices')}>
            Third-Party Notices
          </Button>
        </div>
      </div>

      {/* Danger Zone */}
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
          <Button variant="danger" onClick={() => setShowResetConfirm(true)}>
            Reset...
          </Button>
        </div>
      </div>

      {/* Legal text dialog */}
      {legalModal && (
        <div className="confirm-overlay" onClick={() => setLegalModal(null)}>
          <div ref={legalDialogRef} className="confirm-dialog" onClick={(e) => e.stopPropagation()}>
            <h3 className="confirm-title">
              {legalModal === 'license' ? 'GNU General Public License v3' : 'Third-Party Notices'}
            </h3>
            <pre className="legal-text">{legalText}</pre>
            <div className="confirm-actions">
              <Button variant="secondary" onClick={() => setLegalModal(null)}>
                Close
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* Reset Confirmation Dialog */}
      {showResetConfirm && (
        <div className="confirm-overlay" onClick={() => setShowResetConfirm(false)}>
          <div ref={resetDialogRef} className="confirm-dialog" onClick={(e) => e.stopPropagation()}>
            <h3 className="confirm-title">Reset Database</h3>
            <p className="confirm-message">
              This will permanently delete all tracks, play history, and playlists from the database.
              Your music files and settings on disk will not be touched.
              <br /><br />
              This action cannot be undone.
            </p>
            <div className="confirm-actions">
              <Button variant="secondary" onClick={() => setShowResetConfirm(false)}>
                Cancel
              </Button>
              <Button variant="primary" onClick={handleReset}>
                Reset Everything
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
});

export default Settings;

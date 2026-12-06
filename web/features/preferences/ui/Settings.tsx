// The Settings page: one card list, split into presentational sections.
//
// The page owns all state, the initial load effect, the dynamic-volume handoff
// from App and every side effect (persistence, native calls, appearance event).
// Each `.settings-section` below is a plain component under `./settings/` that
// receives typed values and callbacks; the rendered order, class names, text
// and DOM nesting are unchanged from the pre-split page.

import { useState, useEffect, memo } from 'react';
import { useTraySettings } from '@/features/preferences/useTraySettings';
import { applyMonoFont } from '@/ui/fonts';
import licenseText from '@root/LICENSE?raw';
import noticesText from '@root/THIRD-PARTY-NOTICES.txt?raw';
import { settings } from '@/platform/settings';
import { shell } from '@/platform/shell';
import { getBackbone } from '@/app/instance';
import { SETTING_KEYS as KEYS } from '@/domain/settings/model';
import LibrarySettings from './settings/LibrarySettings';
import PlaybackSettings from './settings/PlaybackSettings';
import LoudnessSection from './settings/LoudnessSection';
import AppearanceSettings from './settings/AppearanceSettings';
import LayoutSettings from './settings/LayoutSettings';
import AboutSettings from './settings/AboutSettings';
import DangerZoneSettings from './settings/DangerZoneSettings';
import SettingsDialogs from './settings/SettingsDialogs';
import type {
  LegalDocument, Platform, SettingsProps, TraySettings,
} from './settings/settingsTypes';

// Re-exported so importers keep taking the page's contract from the page.
export type { LoudnessSettings, QualityTierOption, SettingsProps } from './settings/settingsTypes';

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
  const [monoFont, setMonoFont] = useState('');
  const [uiMode, setUiMode] = useState('unified');
  const [platform, setPlatform] = useState<Platform>('macos');
  const [legalModal, setLegalModal] = useState<LegalDocument | null>(null);
  const [legalText, setLegalText] = useState<string>('');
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

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      settings.get(KEYS.monoFont),
      settings.get(KEYS.uiMode),
      shell.platform(),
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
    await settings.set(KEYS.monoFont, value);
  };

  const handleUnifiedLayoutChange = (unified: boolean): void => {
    const v = unified ? 'unified' : 'classic';
    setUiMode(v);
    settings.set(KEYS.uiMode, v);
    window.dispatchEvent(new Event('fp-appearance-changed'));
  };

  const openLegal = (which: LegalDocument): void => {
    setLegalModal(which);
    setLegalText(which === 'license' ? licenseText : noticesText);
  };

  const handleChangeLibraryDir = async () => {
    // Native replies { canceled, path, libraryDir }; only `path` is consumed.
    const result = asRecord(await getBackbone().client.invoke('selectLibraryDir'));
    if (!result['canceled'] && typeof result['path'] === 'string') {
      await settings.set(KEYS.libraryDir, result['path']);
      onLibraryDirChange(result['path']);
    }
  };

  const handleReset = async () => {
    await getBackbone().client.invoke('resetDatabase');
    setShowResetConfirm(false);
    onResetDatabase();
  };

  const tray: TraySettings = {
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
  };

  return (
    <div className="settings">
      <LibrarySettings
        importMode={importMode}
        onImportModeChange={onImportModeChange}
        libraryDir={libraryDir}
        platform={platform}
        onChangeLibraryDir={handleChangeLibraryDir}
      />

      <PlaybackSettings
        defaultVolume={defaultVolume}
        onDefaultVolumeChange={onDefaultVolumeChange}
        defaultVisualizer={defaultVisualizer}
        onDefaultVisualizerChange={onDefaultVisualizerChange}
        qualityTier={qualityTier}
        qualityTiers={qualityTiers}
        onQualityChange={onQualityChange}
        tray={tray}
      />

      <LoudnessSection loudness={loudness} />

      <AppearanceSettings monoFont={monoFont} onMonoFontChange={handleMonoFontChange} />

      <LayoutSettings
        uiMode={uiMode}
        settingsLoaded={settingsLoaded}
        onUnifiedLayoutChange={handleUnifiedLayoutChange}
      />

      <AboutSettings onOpenLegal={openLegal} />

      <DangerZoneSettings onRequestReset={() => setShowResetConfirm(true)} />

      <SettingsDialogs
        legalModal={legalModal}
        legalText={legalText}
        resetConfirmOpen={showResetConfirm}
        onCloseLegal={() => setLegalModal(null)}
        onCloseReset={() => setShowResetConfirm(false)}
        onReset={handleReset}
      />
    </div>
  );
});

export default Settings;

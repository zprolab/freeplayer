// Shared contracts for the Settings page.
//
// Settings.tsx owns every piece of state, the load effect and the side effects;
// the section components under this directory are presentational. The types
// more than one module needs live here so the page and its sections cannot
// drift apart. Each section's own props interface stays next to that section's
// JSX, where it documents exactly what the section renders.

/** Which shell the page is running in — iOS has no symlinks/library picker. */
export type Platform = 'ios' | 'macos';

/** The legal documents the About section can open. */
export type LegalDocument = 'license' | 'notices';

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

/**
 * Tray / launch-at-login values and their writers, exactly as useTraySettings
 * returns them. Grouped so the Playback section takes one contract instead of
 * ten flat props that are easy to wire to the wrong row.
 */
export interface TraySettings {
  settingsLoaded: boolean;
  trayEnabled: boolean;
  trayNotify: boolean;
  startOnBoot: boolean;
  startHidden: boolean;
  settingsError: string | null;
  changeTrayEnabled: (checked: boolean) => void;
  changeTrayNotify: (checked: boolean) => void;
  changeStartOnBoot: (checked: boolean) => void;
  changeStartHidden: (checked: boolean) => void;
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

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

export interface AppearanceSettingsProps {
  monoFont: string;
  onMonoFontChange: (value: string) => void;
}

/** Appearance: the monospace font used for durations, timestamps and labels. */
export default function AppearanceSettings({
  monoFont,
  onMonoFontChange,
}: AppearanceSettingsProps) {
  return (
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
          onChange={(e) => onMonoFontChange(e.target.value)}
        >
          {MONO_FONTS.map((f) => (
            <option key={f.value || 'default'} value={f.value}>{f.label}</option>
          ))}
        </select>
      </div>
    </div>
  );
}

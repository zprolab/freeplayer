// Presentational control cluster over the visualizer canvas: analysis-quality
// (FFT) tiers, waveform/spectrogram mode buttons, and the off switch. Pure
// props in, JSX out — the class names and SVG shapes are the legacy markup 1:1.
import type { QualityTier } from '@/features/preferences/useVisualizerQuality';

interface VisualizerControlsProps {
  mode: string;
  quality: number;
  tiers: QualityTier[];
  onModeChange: (mode: string) => void;
  changeQuality: (id: unknown) => void;
}

// Mode + analysis quality. Quality trades frequency against time resolution;
// the two are inversely proportional for any window, so it is a preference the
// listener has to pick, not a value with a "correct" setting.
export function VisualizerControls({ mode, quality, tiers, onModeChange, changeQuality }: VisualizerControlsProps) {
  return (
    <div className="visualizer-controls">
      <div className="vis-quality" role="group" aria-label="Analysis quality">
        <span className="vis-quality-label mono">FFT</span>
        {tiers.map((tier) => (
          <button
            key={tier.id}
            type="button"
            className={`vis-quality-btn ${quality === tier.fftSize ? 'vis-quality-btn--active' : ''}`}
            aria-pressed={quality === tier.fftSize}
            onClick={() => changeQuality(tier.id)}
            title={`${tier.label} — ${tier.hint} (${tier.detail})`}
          >
            {tier.label}
          </button>
        ))}
      </div>

      <div className="vis-mode-group">
        <button
          className={`vis-mode-btn ${mode === 'waveform' ? 'vis-mode-btn--active' : ''}`}
          onClick={() => onModeChange('waveform')}
          title="Oscilloscope + Spectrum (V to toggle, Shift+V to cycle)"
        >
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
            <polyline points="1,8 4,3 7,10 10,6 13,13 15,9"/>
          </svg>
        </button>
        <button
          className={`vis-mode-btn ${mode === 'spectrogram' ? 'vis-mode-btn--active' : ''}`}
          onClick={() => onModeChange('spectrogram')}
          title="Spectrogram Waterfall"
        >
          <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor">
            <rect x="1" y="1" width="3" height="14" rx="0.5" opacity="0.3"/>
            <rect x="5" y="3" width="3" height="12" rx="0.5" opacity="0.5"/>
            <rect x="9" y="5" width="3" height="10" rx="0.5" opacity="0.7"/>
            <rect x="13" y="2" width="2" height="13" rx="0.5" opacity="0.9"/>
          </svg>
        </button>
      </div>
      <button
        className="vis-mode-btn vis-mode-btn--off"
        onClick={() => onModeChange('off')}
        title="Turn Off Visualizer"
      >
        <svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
          <line x1="4" y1="4" x2="12" y2="12"/>
          <line x1="12" y1="4" x2="4" y2="12"/>
        </svg>
      </button>
    </div>
  );
}

import { useVisualizerQuality } from '@/features/preferences/useVisualizerQuality';
import { VisualizerControls } from '@/features/playback/ui/waveform/VisualizerControls';
import { useWaveformAnimation } from '@/features/playback/ui/waveform/useWaveformAnimation';

// ═══════════════════════════════════════════════════════════════
//  Component
// ═══════════════════════════════════════════════════════════════

export interface WaveformVisualizerProps {
  audioElement: HTMLAudioElement | null;
  trackId?: number | null;
  mode: string;
  onModeChange: (mode: string) => void;
}

export default function WaveformVisualizer({ audioElement, trackId, mode, onModeChange }: WaveformVisualizerProps) {
  // Shared with the Settings page: the engine owns the live fftSize and both
  // surfaces subscribe, so changing it in one place updates the other.
  const { quality: qualitySize, changeQuality, tiers: qualityTiers } = useVisualizerQuality();
  const quality = qualitySize;

  // Canvas sizing, analyser reads and the rAF loop live in the hook; the canvas
  // ref it returns is the only thing this component has to attach.
  const canvasRef = useWaveformAnimation({ audioElement, trackId, mode, quality });

  if (mode === 'off') {
    return (
      <div className="visualizer visualizer--off">
        <div className="visualizer-off-inner">
          <span className="visualizer-off-label mono">VISUALIZER OFF</span>
          <button className="visualizer-off-btn" onClick={() => onModeChange('waveform')} title="Press V to enable">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
              <polyline points="4 12 10 18 20 6"/>
            </svg>
            Enable
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="visualizer">
      <canvas ref={canvasRef} className="visualizer-canvas" />
      <VisualizerControls
        mode={mode}
        quality={quality}
        tiers={qualityTiers}
        onModeChange={onModeChange}
        changeQuality={changeQuality}
      />
    </div>
  );
}

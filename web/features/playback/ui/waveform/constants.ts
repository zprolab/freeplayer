// ── Canvas palette and panel layout ──
// These are the legacy visualizer colours, kept as literal CSS colour strings
// because they are painted straight onto the canvas (not part of the CSS design
// token set). Changing any of them changes the rendered canvas.
export const WAVEFORM_COLOR = '#e24329';
export const WAVEFORM_GLOW = 'rgba(197, 54, 31, 0.22)';
export const BG_COLOR = '#1a1a1e';
export const GRID_COLOR = 'rgba(13, 122, 65, 0.14)';
export const GRID_MAJOR = 'rgba(13, 122, 65, 0.28)';
export const LABEL_COLOR = 'rgba(255, 255, 255, 0.45)';
export const LABEL_DIM = 'rgba(255, 255, 255, 0.25)';

export const LAYOUT = {
  waveformTop: 0.08,
  waveformHeight: 0.47,
  dividerH: 0.02,
  spectrumHeight: 0.38,
};

export const MIN_SPECTROGRAM_ROWS = 100;
export const MAX_SPECTROGRAM_ROWS = 800;

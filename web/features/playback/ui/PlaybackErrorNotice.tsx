import { Button } from '@/ui/components/index';

// PlaybackErrorNotice — the user-visible half of a playback failure.
//
// A missing file or a codec the WebView cannot decode used to stop at
// console.error/diagnostics: the transport kept claiming "playing" and the
// progress bar kept moving, so the only symptom was silence. This banner names
// the track and the media error. It is dismissible because the failed track
// stays current — the engine adopts a track before it hands it to the media
// element, and usePlayback publishes that attempted track up front, so a
// rejected play leaves the bar/row on the track the engine actually holds (no
// automatic skip yet).
//
// App.jsx mounts it and owns the state; the contract is deliberately tiny.
export interface PlaybackErrorInfo {
  name?: string;
  message?: string;
  src?: string;
  trackTitle?: string;
}

export interface PlaybackErrorNoticeProps {
  error: PlaybackErrorInfo | null;
  onDismiss: () => void;
}

export default function PlaybackErrorNotice({ error, onDismiss }: PlaybackErrorNoticeProps) {
  if (!error) return null;

  const title = error.trackTitle || trackNameFromSrc(error.src) || 'Unknown track';
  const reason = error.message ? `${error.name}: ${error.message}` : (error.name || 'Playback error');

  return (
    <div className="playback-error-notice" role="alert">
      <svg
        className="playback-error-notice-icon"
        width="18"
        height="18"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        aria-hidden="true"
      >
        <circle cx="12" cy="12" r="10" />
        <line x1="12" y1="8" x2="12" y2="12" />
        <line x1="12" y1="16" x2="12.01" y2="16" />
      </svg>
      <div className="playback-error-notice-text">
        <span className="playback-error-notice-title">{title}</span>
        <span className="playback-error-notice-reason mono">{reason}</span>
      </div>
      <Button variant="secondary" size="sm" onClick={onDismiss}>Dismiss</Button>
    </div>
  );
}

// The source carries the whole path percent-encoded after the shell's media
// base (`media://` on WebKit, a loopback HTTP base on Chromium hosts). When the
// engine has no track title (e.g. an error emitted before a track was assigned
// — a rejected play() attempt carries the title, see usePlayback) the file name
// is still the most useful label available.
function trackNameFromSrc(src?: string): string {
  if (!src) return '';
  try {
    const shell = typeof window !== 'undefined' ? window.__FP_SHELL : null;
    const base = (shell && typeof shell.mediaBase === 'string' && shell.mediaBase) || 'media://';
    const path = src.startsWith(base) ? decodeURIComponent(src.slice(base.length)) : src;
    return path.split('/').pop() || '';
  } catch {
    // no-report: this only formats an already-visible playback error.
    return '';
  }
}

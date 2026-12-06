let lastPlayback = 0;

interface DiagnosticsApi {
  log(level: string, msg: string): unknown;
}

/** Read one field from an untrusted hook payload without assuming its shape. */
function readField(payload: unknown, key: string): unknown {
  if (!payload || typeof payload !== 'object') return undefined;
  return (payload as Record<string, unknown>)[key];
}

function safe(value: unknown): string {
  try { return JSON.stringify(value); } catch { return String(value); }
}

export function activate(api: DiagnosticsApi) {
  const write = (level: string, message: string) => api.log(level, message);
  return {
    onTrackChanged(track: unknown) {
      write('info', `Track changed: ${safe({ id: readField(track, 'id'), title: readField(track, 'title'), artist: readField(track, 'artist'), file: readField(track, 'file_path') })}`);
    },
    onPlaybackChanged(state: unknown) {
      const now = Date.now();
      if (now - lastPlayback < 1000 && readField(state, 'isPlaying')) return;
      lastPlayback = now;
      write('info', `Playback state: ${safe({ isPlaying: !!readField(state, 'isPlaying'), currentTime: readField(state, 'currentTime'), duration: readField(state, 'duration') })}`);
    },
  };
}

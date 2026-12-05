let lastPlayback = 0;

function safe(value: unknown): string {
  try { return JSON.stringify(value); } catch { return String(value); }
}

export function activate(api: any) {
  const write = (level: string, message: string) => api.log(level, message);
  return {
    onTrackChanged(track: any) {
      write('info', `Track changed: ${safe({ id: track?.id, title: track?.title, artist: track?.artist, file: track?.file_path })}`);
    },
    onPlaybackChanged(state: any) {
      const now = Date.now();
      if (now - lastPlayback < 1000 && state?.isPlaying) return;
      lastPlayback = now;
      write('info', `Playback state: ${safe({ isPlaying: !!state?.isPlaying, currentTime: state?.currentTime, duration: state?.duration })}`);
    },
  };
}

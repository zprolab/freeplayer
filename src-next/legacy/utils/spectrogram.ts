// Shift spectrogram history up by one row and append the new frame.
// Returns the buffer (same instance when possible) — the caller keeps a
// module-level reference across frames so history survives remounts.
export function pushSpectrogramFrame(
  buffer: Uint8Array[] | null,
  numRows: number,
  freqData: Uint8Array,
): Uint8Array[] {
  let nextBuffer = buffer;
  if (!nextBuffer || nextBuffer.length !== numRows || nextBuffer[0]?.length !== freqData.length) {
    const oldLen = nextBuffer ? nextBuffer.length : 0;
    const next: Uint8Array[] = new Array(numRows);
    const diff = numRows - oldLen;
    for (let i = 0; i < numRows; i++) {
      next[i] = new Uint8Array(freqData.length);
      const src = nextBuffer && i >= diff ? nextBuffer[i - diff] : null;
      if (src) next[i]!.set(src);
    }
    nextBuffer = next;
  }
  // Byte-copy each row into the one above. Array.prototype.copyWithin would
  // move references instead, aliasing rows onto the same Uint8Array and
  // collapsing the whole history onto the latest frame.
  for (let i = 0; i < numRows - 1; i++) {
    nextBuffer[i]!.set(nextBuffer[i + 1]!);
  }
  nextBuffer[numRows - 1]!.set(freqData);
  return nextBuffer;
}

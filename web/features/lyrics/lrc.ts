// Leading time tag: [mm:ss], [mm:ss.xx], [mm:ss.xxx] and the [mm:ss:xx]
// hundredths form. Sticky so only tags at the current position of the line are
// consumed — a time-looking tag inside the lyric body is ordinary text.
const LEADING_TIME_TAG = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/y;

// LRC global offset, typically on its own line: [offset:+500] / [offset:-500].
// Milliseconds; a positive value shifts every timestamp later.
const OFFSET_TAG = /^\[\s*offset\s*:\s*([+-]?\d+)\s*\]$/i;

/**
 * Parse raw LRC text into an array of { time, text } entries.
 *
 * Only *leading* time tags are consumed, repeatedly from the start of the line:
 * `[00:10][00:20]chorus` yields one entry per timestamp, and the text is
 * everything after the last leading tag so `]` inside the lyric body survives.
 * Metadata tags ([ti:], [ar:], [al:], [length:], ...) are ignored; a global
 * [offset:±ms] tag adds that offset to every parsed time.
 */
export interface LrcEntry {
  time: number;
  text: string;
}

export function parseLRC(raw?: string | null): LrcEntry[] {
  if (!raw) return [];

  const lines = raw.split(/\r\n|\r|\n/);
  const entries: LrcEntry[] = [];
  let offsetMs = 0;

  for (const sourceLine of lines) {
    const line = sourceLine.trim();
    if (!line) continue;

    // Metadata tags are only meaningful when they lead the line. The one with
    // playback semantics is offset; everything else is skipped.
    const offsetMatch = OFFSET_TAG.exec(line);
    if (offsetMatch) {
      offsetMs = parseInt(offsetMatch[1]!, 10) || 0;
      continue;
    }

    // Consume time tags ONLY from the start. Anything after the last one is the
    // lyric text, even when it contains '[' / ']' characters.
    const times: number[] = [];
    let pos = 0;
    for (;;) {
      LEADING_TIME_TAG.lastIndex = pos;
      const match = LEADING_TIME_TAG.exec(line);
      if (!match) break;

      const minutes = parseInt(match[1]!, 10);
      const seconds = parseInt(match[2]!, 10);
      const hundredths = match[3]
        ? parseInt(match[3].padEnd(2, '0').slice(0, 2), 10)
        : 0;
      times.push(minutes * 60 + seconds + hundredths / 100);

      pos = LEADING_TIME_TAG.lastIndex;
      // Tolerate whitespace between adjacent leading tags: "[00:01] [00:02]x".
      while (pos < line.length && (line[pos] === ' ' || line[pos] === '\t')) pos++;
    }

    if (times.length === 0) continue; // metadata line / plain text: no timing

    const text = sanitizeText(line.slice(pos).trim());
    if (!text) continue; // skip empty lyric lines

    // Every timestamp gets its own entry: the same text legitimately repeats at
    // several times (chorus lines), so expansion must not be collapsed by text.
    for (const time of times) entries.push({ time, text });
  }

  // The offset is global: apply it after the whole file is read so it shifts
  // timestamps that appeared before the [offset:] tag too. A negative offset can
  // move an early line before zero; clamp so a seek target never goes negative.
  const offsetSeconds = offsetMs / 1000;
  const decorated = entries.map((entry, index) => ({
    time: Math.max(0, entry.time + offsetSeconds),
    text: entry.text,
    index, // explicit tiebreaker: equal timestamps keep their file order
  }));
  decorated.sort((a, b) => a.time - b.time || a.index - b.index);

  // Deduplicate EXACT (time, text) pairs only. The previous implementation
  // dropped any entry whose text matched the previous entry's text, which
  // collapsed a repeated refrain to one timestamp; identical text at different
  // times is valid LRC.
  const seen = new Set<string>();
  const result: Array<{ time: number; text: string }> = [];
  for (const { time, text } of decorated) {
    const key = `${time}\u0000${text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({ time, text });
  }

  return result;
}

/**
 * Sanitize lyric text: replace control chars and non-renderable glyphs
 * with spaces so we never show tofu (□) or ? as placeholders.
 */
export function sanitizeText(text: string | null | undefined): string | null | undefined {
  if (!text) return text;
  let result = '';
  // Iterate by code point (for...of), not UTF-16 unit. Indexing text[i] and
  // skipping the trailing surrogate of a pair appended ONLY the low surrogate,
  // so every non-BMP character (emoji, rare CJK ext) came out as a lone
  // surrogate — the exact tofu this function exists to avoid.
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (
      cp === undefined ||
      cp <= 0x08 ||                           // C0 controls (except \t=0x09, \n=0x0A, \r=0x0D)
      cp === 0x0B || cp === 0x0C ||           // VT, FF
      (cp >= 0x0E && cp <= 0x1F) ||           // rest of C0
      (cp >= 0x7F && cp <= 0x9F) ||           // DEL + C1 controls
      (cp >= 0x200B && cp <= 0x200F) ||       // zero-width space & joiners
      (cp >= 0x2028 && cp <= 0x202E) ||       // line/paragraph sep, bidi controls
      (cp >= 0x2060 && cp <= 0x206F) ||       // word joiner, invisible operators
      cp === 0xFEFF ||                        // BOM / zero-width no-break space
      cp === 0xFFFD                           // replacement character
    ) {
      result += ' ';
    } else {
      result += ch;
    }
  }
  return result;
}

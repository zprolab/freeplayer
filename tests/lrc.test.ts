import { describe, it, expect } from 'vitest';
import { parseLRC, sanitizeText } from '@/features/lyrics/lrc';

describe('sanitizeText', () => {
  it('keeps non-BMP characters intact instead of emitting lone surrogates', () => {
    // Regression: the old loop skipped the high surrogate and appended only
    // the low one, so every emoji / rare CJK ext char rendered as tofu.
    const out = sanitizeText('晚安 🌙 ok')!;
    expect(out).toBe('晚安 🌙 ok');
    for (let i = 0; i < out.length; i++) {
      const c = out.charCodeAt(i);
      if (c >= 0xd800 && c <= 0xdbff) {
        const n = out.charCodeAt(i + 1);
        expect(n >= 0xdc00 && n <= 0xdfff).toBe(true);
        i++;
      } else {
        expect(c >= 0xdc00 && c <= 0xdfff).toBe(false);
      }
    }
  });

  it('replaces control and invisible characters with spaces', () => {
    expect(sanitizeText('a\u0000b\u200Bc')).toBe('a b c');
    expect(sanitizeText('x\uFEFFy')).toBe('x y');
  });
});

describe('parseLRC', () => {
  it('parses timestamped lines and preserves emoji text', () => {
    const entries = parseLRC('[00:12.50]晚安 🌙\n[00:15]再见');
    expect(entries).toHaveLength(2);
    expect(entries[0].text).toBe('晚安 🌙');
    expect(entries[0].time).toBeCloseTo(12.5);
    expect(entries[1].text).toBe('再见');
  });

  it('skips metadata-only lines', () => {
    expect(parseLRC('[ti:Song]\n[ar:Artist]')).toEqual([]);
  });

  it('expands multiple leading timestamps into an entry per timestamp', () => {
    const entries = parseLRC('[00:10][00:20]chorus');
    expect(entries).toEqual([
      { time: 10, text: 'chorus' },
      { time: 20, text: 'chorus' },
    ]);
  });

  it('keeps ] characters that belong to the lyric body', () => {
    // The old parser took everything after the LAST ']' on the line, so a
    // bracket in the text emptied the line.
    expect(parseLRC('[00:12.30]Hello [world]')).toEqual([
      { time: 12.3, text: 'Hello [world]' },
    ]);
    expect(parseLRC('[00:01][Chorus] sing')).toEqual([
      { time: 1, text: '[Chorus] sing' },
    ]);
  });

  it('applies a positive [offset:ms] to every timestamp', () => {
    const entries = parseLRC('[offset:+500]\n[00:01]a\n[00:20.50]b');
    expect(entries).toHaveLength(2);
    expect(entries[0].time).toBeCloseTo(1.5);
    expect(entries[1].time).toBeCloseTo(21);
  });

  it('applies a negative [offset:ms] and clamps times at zero', () => {
    const entries = parseLRC('[offset:-1500]\n[00:01]a\n[00:02]b');
    expect(entries).toHaveLength(2);
    // 1s - 1.5s would be negative; the seek target must never go below 0.
    expect(entries[0].time).toBe(0);
    expect(entries[1].time).toBeCloseTo(0.5);
  });

  it('ignores metadata tags mixed in with lyric lines', () => {
    const entries = parseLRC([
      '[ti:Song title]',
      '[ar:Artist]',
      '[al:Album]',
      '[length:03:20]',
      '[by:Someone]',
      '[00:01]first',
      '[offset:0]',
      '[00:02.50]second',
    ].join('\n'));
    expect(entries).toEqual([
      { time: 1, text: 'first' },
      { time: 2.5, text: 'second' },
    ]);
  });

  it('ignores malformed time tags instead of throwing or mis-timing them', () => {
    expect(parseLRC([
      '[00:1]one-digit seconds',
      '[aa:bb]not a tag',
      '[00:10missing close',
      '00:10]not leading',
      '[1234:00]too many minute digits',
    ].join('\n'))).toEqual([]);
  });

  it('handles CRLF line endings', () => {
    expect(parseLRC('[00:01]a\r\n[00:02]b\r\n')).toEqual([
      { time: 1, text: 'a' },
      { time: 2, text: 'b' },
    ]);
  });

  it('dedupes only exact (time, text) pairs, not repeated text at other times', () => {
    const entries = parseLRC('[00:10]chorus\n[00:10]chorus\n[00:20]chorus');
    expect(entries).toEqual([
      { time: 10, text: 'chorus' },
      { time: 20, text: 'chorus' },
    ]);
    // Same timestamp with different text is two distinct lyrics.
    expect(parseLRC('[00:10]a\n[00:10]b')).toHaveLength(2);
  });

  it('parses the [mm:ss:xx] hundredths form and .xxx fractions', () => {
    const entries = parseLRC('[01:02:34]colon\n[00:03.250]dot');
    expect(entries).toHaveLength(2);
    // Sorted by time: the dots form comes first.
    expect(entries[0].text).toBe('dot');
    expect(entries[0].time).toBeCloseTo(3.25);
    expect(entries[1].text).toBe('colon');
    expect(entries[1].time).toBeCloseTo(62.34);
  });

  it('sorts by time while preserving file order for equal timestamps', () => {
    const entries = parseLRC('[00:30]late\n[00:10]early\n[00:10]also early');
    expect(entries.map((e) => e.text)).toEqual(['early', 'also early', 'late']);
    expect(entries.map((e) => e.time)).toEqual([10, 10, 30]);
  });
});

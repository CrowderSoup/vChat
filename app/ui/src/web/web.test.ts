import { describe, expect, it } from 'vitest';
import { browserName } from '../lib/backend';
import { sseParser } from './sse';
import { fromBase64, toBase64 } from './vault';

describe('sseParser', () => {
  it('waits for whole events, however they are cut', () => {
    const parse = sseParser();
    expect(parse('event: wa')).toEqual([]);
    expect(parse('ke\ndata: {}\n\n: ping\n\nevent: typing\ndata: {"a"')).toEqual([{ event: 'wake', data: '{}' }]);
    expect(parse(':1}\n\n')).toEqual([{ event: 'typing', data: '{"a":1}' }]);
  });
});

describe('base64', () => {
  it('round-trips bytes, long ones too', () => {
    const bytes = Uint8Array.from({ length: 100_000 }, (_, i) => (i * 7) % 256);
    expect(fromBase64(toBase64(bytes))).toEqual(bytes);
  });
});

describe('browserName', () => {
  it('names what the phone will ask about', () => {
    const win = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36';
    expect(browserName(win)).toBe('Chrome on Windows');
    expect(browserName(`${win} Edg/148.0.0.0`)).toBe('Edge on Windows');
    expect(browserName('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15')).toBe('Safari on Mac');
    expect(browserName('Mozilla/5.0 (X11; Linux x86_64; rv:148.0) Gecko/20100101 Firefox/148.0')).toBe('Firefox on Linux');
  });
});

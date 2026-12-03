import { describe, expect, it } from 'vitest';
import { deviceName } from './backend';

describe('deviceName', () => {
  it('reads the model from an Android WebView', () => {
    expect(
      deviceName(
        'Mozilla/5.0 (Linux; Android 15; Pixel 8 Build/AP4A.250105.002; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0 Mobile Safari/537.36',
      ),
    ).toBe('Pixel 8');
    expect(deviceName('Mozilla/5.0 (Linux; Android 14; SM-S921U) AppleWebKit/537.36')).toBe('SM-S921U');
  });

  it('falls back when Chrome hides the model', () => {
    expect(deviceName('Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36')).toBe('Android phone');
  });

  it('names computers', () => {
    expect(deviceName('Mozilla/5.0 (X11; Linux aarch64) AppleWebKit/605.1.15')).toBe('Linux computer');
    expect(deviceName('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15')).toBe('Mac');
  });
});

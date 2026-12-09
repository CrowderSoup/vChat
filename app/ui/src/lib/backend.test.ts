import { describe, expect, it } from 'vitest';
import { deviceName, isGifFile, photoLabel, type PhotoRef } from './backend';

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

import { bodyParts, chatName, firstEmoji, firstUrl, mentionParts, typingName, when, type Chat } from './backend';

const dm: Chat = { id: 'x', kind: 'dm', peer_handle: 'AveryQuinn', title: 'Avery', space: null, notify: 'all', save_photos: false };

describe('chatName', () => {
  it('prefers the display name, then the handle; channels get a #', () => {
    expect(chatName(dm)).toBe('Avery');
    expect(chatName({ ...dm, title: null })).toBe('@AveryQuinn');
    expect(chatName({ ...dm, kind: 'channel', title: 'general' })).toBe('#general');
  });
});

describe('mentionParts', () => {
  it('splits out @mentions, not emails', () => {
    expect(mentionParts('hi @AveryQuinn, dinner?')).toEqual([
      { text: 'hi ', mention: false },
      { text: '@AveryQuinn', mention: true },
      { text: ', dinner?', mention: false },
    ]);
    expect(mentionParts('me@home.com')).toEqual([{ text: 'me@home.com', mention: false }]);
  });
});

describe('when', () => {
  const now = new Date(2026, 11, 4, 15, 0);
  it('shows a time today and a weekday this week', () => {
    expect(when(new Date(2026, 11, 4, 9, 5).getTime(), now)).toMatch(/9:05/);
    expect(when(new Date(2026, 11, 2, 9, 5).getTime(), now)).toMatch(/Wed/);
    expect(when(new Date(2026, 10, 20, 9, 5).getTime(), now)).toMatch(/Nov/);
  });
});

describe('firstEmoji', () => {
  it('keeps one whole emoji, skin tones and ZWJ families included', () => {
    expect(firstEmoji('👍🏽 nice')).toBe('👍🏽');
    expect(firstEmoji('👨‍👩‍👧')).toBe('👨‍👩‍👧');
    expect(firstEmoji('🇺🇸')).toBe('🇺🇸');
    expect(firstEmoji('❤️')).toBe('❤️');
  });
  it('refuses letters', () => {
    expect(firstEmoji('ok')).toBeNull();
    expect(firstEmoji('  ')).toBeNull();
  });
});

describe('links', () => {
  it('finds the first link, without trailing punctuation', () => {
    expect(firstUrl('look: https://example.com/a?b=1.')).toBe('https://example.com/a?b=1');
    expect(firstUrl('(see https://en.wikipedia.org/wiki/Cat_(disambiguation))')).toBe(
      'https://en.wikipedia.org/wiki/Cat_(disambiguation)',
    );
    expect(firstUrl('(see https://example.com/x)')).toBe('https://example.com/x');
    expect(firstUrl('no link, just example.com')).toBeNull();
    expect(firstUrl('javascript:alert(1)')).toBeNull();
  });

  it('splits a body into text, mentions and links', () => {
    expect(bodyParts('@AveryQuinn look https://youtu.be/x! ok')).toEqual([
      { text: '@AveryQuinn', mention: true },
      { text: ' look ', mention: false },
      { text: 'https://youtu.be/x', url: 'https://youtu.be/x' },
      { text: '! ok', mention: false },
    ]);
  });
});

import { personName, photosOf, quoteOf, type Message } from './backend';

const message = (over: Partial<Message>): Message => ({
  id: 'm',
  chat: 'x',
  sender_handle: 'AveryQuinn',
  body: '',
  kind: 'text',
  sent_at: 0,
  outgoing: false,
  state: 'sent',
  delivered: false,
  mentions: [],
  photo: null,
  reactions: [],
  ...over,
});
const ref = { blob: 'b', width: 1, height: 1, preview: '', size: 1 };

describe('replies and photos', () => {
  it('quotes the start of the text, or "Photo"', () => {
    const long = quoteOf(message({ body: 'word '.repeat(40) }));
    expect([...long.text].length).toBe(80);
    expect(long.text.endsWith('…')).toBe(true);
    expect(quoteOf(message({ body: 'two\nlines' })).text).toBe('two lines');
    expect(quoteOf(message({ kind: 'photo', photo: ref })).text).toBe('Photo');
  });

  it('lists a message’s photos, old single-photo ones too', () => {
    expect(photosOf(message({ photo: ref }))).toEqual([ref]);
    expect(photosOf(message({ photo: ref, photos: [ref, ref] }))).toHaveLength(2);
    expect(photosOf(message({}))).toEqual([]);
  });

  it('names people', () => {
    expect(personName('aaron', 'Aaron', dm)).toBe('You');
    expect(personName('averyquinn', 'aaron', dm)).toBe('Avery');
    expect(personName('kid', 'aaron', dm)).toBe('kid');
  });
});

describe('typingName', () => {
  it("uses the DM's display name for the other person, else the handle", () => {
    expect(typingName(dm, 'averyquinn')).toBe('Avery');
    expect(typingName({ ...dm, title: null }, 'AveryQuinn')).toBe('AveryQuinn');
    expect(typingName({ ...dm, kind: 'channel', title: 'general', peer_handle: null }, 'AveryQuinn')).toBe('AveryQuinn');
  });
});

describe('GIFs', () => {
  const ref = (mime?: string): PhotoRef => ({ blob: 'b', width: 1, height: 1, preview: '', size: 1, mime });
  const msg = (photos: PhotoRef[]) => ({ photo: photos[0] ?? null, photos }) as unknown as Message;

  it('says GIF for GIFs', () => {
    expect(photoLabel(msg([ref('image/gif')]))).toBe('GIF');
    expect(photoLabel(msg([ref('image/gif'), ref('image/gif')]))).toBe('2 GIFs');
    expect(photoLabel(msg([ref('image/gif'), ref()]))).toBe('2 photos');
    // An older sender's photo: no mime.
    expect(photoLabel(msg([ref()]))).toBe('Photo');
  });

  it('knows a GIF by its bytes', async () => {
    expect(await isGifFile(new File([new TextEncoder().encode('GIF89a....')], 'x'))).toBe(true);
    expect(await isGifFile(new File([new Uint8Array([0xff, 0xd8, 0xff])], 'x', { type: 'image/jpeg' }))).toBe(false);
  });
});

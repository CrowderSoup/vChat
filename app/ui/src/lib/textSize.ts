// How big text is: Android's font size (asked of Rust) times vChat's own
// Text size (Normal / Large / Larger, kept on this device). Both end up as
// CSS variables on <html>; app.css sizes the root font from them.
import { call } from './backend.ts';

export const TEXT_SIZES = [
  { label: 'Normal', value: 1 },
  { label: 'Large', value: 1.15 },
  { label: 'Larger', value: 1.3 },
] as const;

const KEY = 'vchat-text-size';
let phone = 1;

export function textSize(): number {
  const saved = Number(localStorage.getItem(KEY));
  return TEXT_SIZES.some((s) => s.value === saved) ? saved : 1;
}

export function setTextSize(value: number) {
  localStorage.setItem(KEY, String(value));
  apply();
}

export function phoneScale(): number {
  return phone;
}

function apply() {
  const root = document.documentElement;
  const size = textSize();
  root.style.setProperty('--font-scale', String(phone));
  root.style.setProperty('--text-size', String(size));
  // At big sizes, let bubbles go wider so lines don't break every two words.
  root.style.setProperty('--bubble-max', phone * size >= 1.25 ? '86%' : '78%');
}

/** Read the phone's scale again (on start, and when the app comes back). */
export async function refreshScale() {
  try {
    const scale = await call('font_scale');
    if (Number.isFinite(scale) && scale > 0) phone = scale;
  } catch {
    // Keep what we had.
  }
  apply();
}

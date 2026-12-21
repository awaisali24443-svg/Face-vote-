// Real blink transition: open -> closed -> open on the same tracked
// face. A still photo (constant eye ratio, open or closed) and hand
// tremor (tiny jitter) cannot satisfy this.
export function detectBlinkTransition(history: number[]): boolean {
  if (!Array.isArray(history) || history.length < 6) return false;
  const h = history.filter((v) => Number.isFinite(v));
  if (h.length < 6) return false;
  // Find a closed dip with open eyes before AND after it.
  for (let i = 2; i < h.length - 2; i++) {
    const before = Math.max(...h.slice(Math.max(0, i - 6), i));
    const after = Math.max(...h.slice(i + 1, i + 7));
    const dip = h[i];
    const baseline = Math.min(before, after);
    if (
      baseline >= 0.23 &&
      dip <= 0.21 &&
      dip <= baseline * 0.74 &&
      before >= baseline * 0.92 &&
      after >= baseline * 0.92
    ) {
      return true;
    }
  }
  return false;
}

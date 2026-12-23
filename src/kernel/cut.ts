/** The first `max` characters at most, without half of an emoji at the end. */
export function cut(text: string, max: number): string {
  return text.slice(0, cutIndex(text, max));
}

export function cutIndex(text: string, max: number): number {
  if (text.length <= max) return text.length;
  return max > 1 && /[\ud800-\udbff][\udc00-\udfff]/.test(text.slice(max - 1, max + 1)) ? max - 1 : max;
}

/**
 * An id as the database and Microsoft store it, from any way of writing it
 * they both read as the same one (capitals, braces, no hyphens). Null when
 * the text is not such an id.
 */
export function storedId(text: string): string | null {
  const hex = text.replace(/[{}-]/g, '').toLowerCase();
  return /^[0-9a-f]{32}$/.test(hex) ? hex.replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-') : null;
}

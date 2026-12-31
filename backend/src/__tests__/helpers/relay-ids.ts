/**
 * Ids as Google and Microsoft write them. The tests name a thing with a word
 * that says what it is (`owner-onedrive`, `sales-chat`); what is sent and what
 * the stand-ins keep has the id: with the colons, commas, exclamation marks
 * and at signs the vendors use.
 */
import { createHash } from 'node:crypto';

const NAME = /(?<![\w-])[a-z]+(?:-[a-z]+)*-(onedrive|library|site|chat|share|item|folder|pc|book|key|phone|file|drive|team|channel|event|task|plan|bucket)(?![\w-])/g;
const names = new Map<string, string>();

const guid = (hex: string) => `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
function idOf(name: string, kind: string): string {
  const hash = createHash('sha256').update(name);
  const bytes = hash.digest();
  const [hex, text] = [bytes.toString('hex'), Buffer.concat([bytes, bytes]).toString('base64url')];
  switch (kind) {
    case 'onedrive': case 'library': return `b!${text.slice(0, 64)}`;
    case 'site': return `corp.sharepoint.example,${guid(hex)},${guid(hex.slice(32))}`;
    case 'chat': return `19:${hex.slice(0, 32)}@thread.v2`;
    case 'channel': return `19:${hex.slice(0, 32)}@thread.tacv2`;
    case 'share': return `u!${Buffer.from(`https://corp.sharepoint.example/:w:/g/${text.slice(0, 20)}`).toString('base64url')}`;
    case 'item': case 'folder': return `01${hex.slice(0, 32).toUpperCase()}`;
    case 'file': return `1${text.slice(0, 43)}`;
    case 'drive': return `0A${text.slice(0, 13)}Uk9PVA`;
    case 'phone': return `AFi${text.slice(0, 61)}`;
    case 'event': return hex.slice(0, 26);
    case 'task': case 'plan': case 'bucket': return text.slice(0, 28);
    default: return guid(hex);
  }
}

/** The text with an id in place of each such word. */
export const withRealIds = (text: string): string => text.replace(NAME, (name, kind) => {
  const id = idOf(name, kind);
  names.set(id, name);
  return id;
});
/** And back, for what a test compares. */
export const withNames = (text: string): string => [...names].reduce((all, [id, name]) => all.replaceAll(id, name), text);
/** A map whose keys and values are kept with the ids. */
export class ByRealId<V> extends Map<string, V> {
  override set(key: string, value: V): this { return super.set(withRealIds(key), JSON.parse(withRealIds(JSON.stringify(value)))); }
}

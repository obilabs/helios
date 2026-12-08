// Themes in Helios.
//
// Colours come from the shared ObiLabs theme (@obilabs/ui-foundation). Two
// choices decide what a person sees, and both are kept on the server
// (/api/v1/themes):
//   - the organisation's theme, an accent colour an administrator picks: a
//     built-in one (Helios, Aegis) or one of the organisation's own;
//   - each person's mode: light, dark or match my device.
// The boot script in index.html (vite.config.ts) paints what this browser saw
// last time before the first frame; syncThemeFromServer() then applies what
// the server says.
import {
  PRODUCT_DEFAULTS,
  applyModePreference,
  applyTheme,
  isThemeId,
  type CustomTheme,
  type ModePreference,
} from '@obilabs/ui-foundation';
import { authFetch } from '../config/api';

export const HELIOS = PRODUCT_DEFAULTS.helios;

export interface ThemeState {
  themes: CustomTheme[];
  organizationTheme: string;
  mode: ModePreference | null;
  canManage: boolean;
}

/** Show the organisation's theme, given its key and the organisation's own themes. */
export function applyOrganizationTheme(key: string, themes: CustomTheme[]): void {
  const custom = themes.find((t) => t.id === key);
  applyTheme(custom ?? (isThemeId(key) ? key : HELIOS.theme));
}

/** Show a person's light / dark / device choice (null: the Helios default). */
export function applyMode(mode: ModePreference | null): void {
  applyModePreference(mode, HELIOS.mode);
}

/** The themes, the organisation's theme and the caller's mode. Null when not signed in or on error. */
export async function fetchThemeState(): Promise<ThemeState | null> {
  try {
    const res = await authFetch('/api/v1/themes');
    if (!res.ok) return null;
    const body = await res.json();
    return body?.success ? (body.data as ThemeState) : null;
  } catch {
    return null;
  }
}

/** Load both choices from the server and apply them. Call once signed in. */
export async function syncThemeFromServer(): Promise<ThemeState | null> {
  const state = await fetchThemeState();
  if (state) {
    applyOrganizationTheme(state.organizationTheme, state.themes);
    applyMode(state.mode);
  }
  return state;
}

/** Apply and save the caller's own mode. Resolves false when it could not be saved. */
export async function saveMode(mode: ModePreference): Promise<boolean> {
  applyMode(mode);
  try {
    const res = await authFetch('/api/v1/themes/mode', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

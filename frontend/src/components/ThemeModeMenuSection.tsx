import { useEffect, useState } from 'react';
import { currentModePreference, type ModePreference } from '@obilabs/ui-foundation';
import { ModePreferenceField } from '@obilabs/ui-foundation/react';
import { HELIOS, fetchThemeState, saveMode } from '../services/theme.service';

/**
 * Light, dark or match my device, in the menu under the person's initials:
 * the one place it is chosen. Saved on the person's account, so it follows
 * them to every browser. The organization's color is set by an
 * administrator in Settings > Organization > Themes.
 */
export function ThemeModeMenuSection() {
  const [mode, setMode] = useState<ModePreference>(currentModePreference() ?? HELIOS.mode);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    fetchThemeState().then((state) => {
      if (live && state) setMode(state.mode ?? HELIOS.mode);
    });
    return () => {
      live = false;
    };
  }, []);

  const choose = async (next: ModePreference) => {
    setMode(next);
    setError(null);
    if (!(await saveMode(next))) setError('Shown here, but not saved to your account. Try again later.');
  };

  return (
    <div className="menu-theme-mode">
      <ModePreferenceField value={mode} onChange={choose} name="helios-mode-preference" />
      {error && <p className="menu-theme-mode-error">{error}</p>}
    </div>
  );
}

/**
 * Text for one side of a Helios/Google difference. Every value carries its own
 * label, because on a phone the table headings are hidden and two bare values
 * (an address and "empty") gave no way to tell which system held which.
 */
export interface DriftSide {
  system: 'Helios' | 'Google';
  label: string;
  text: string;
  isSet: boolean;
}

export function driftSides(heliosValue: string | null, platformValue: string | null): DriftSide[] {
  const side = (system: DriftSide['system'], value: string | null): DriftSide => {
    const isSet = typeof value === 'string' && value.trim() !== '';
    return { system, label: `In ${system}`, text: isSet ? (value as string) : 'not set', isSet };
  };
  return [side('Helios', heliosValue), side('Google', platformValue)];
}

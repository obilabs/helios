/**
 * Fill `{{name}}` placeholders in text an admin wrote (auto-replies,
 * signatures). Pure. A known name with no value becomes empty; an unknown name
 * is left as written so a typo stays visible to the admin instead of quietly
 * disappearing.
 */
export function fillTemplateVariables(text: string, variables: Record<string, string | null | undefined>): string {
  return text.replace(/\{\{\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\}\}/g, (whole, name: string) => {
    const key = name.toLowerCase();
    return Object.prototype.hasOwnProperty.call(variables, key) ? String(variables[key] ?? '') : whole;
  });
}

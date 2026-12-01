import { describe, it, expect } from '@jest/globals';
import { fillTemplateVariables } from '../lib/template-variables.js';

describe('fillTemplateVariables', () => {
  it("fills the default offboarding auto-reply (it went out unfilled until 2026-12-01)", () => {
    const text = 'Thank you for your email. {{first_name}} {{last_name}} is no longer with {{company_name}}. For assistance, please contact {{manager_email}}.';
    expect(fillTemplateVariables(text, { first_name: 'Jordan', last_name: 'Pike', company_name: 'Gridworx', manager_email: 'marcus@example.com' }))
      .toBe('Thank you for your email. Jordan Pike is no longer with Gridworx. For assistance, please contact marcus@example.com.');
  });

  it('accepts spaces and any case inside the braces', () => {
    expect(fillTemplateVariables('Hi {{ First_Name }}', { first_name: 'Sam' })).toBe('Hi Sam');
  });

  it('empties a known variable with no value, and leaves an unknown one visible', () => {
    expect(fillTemplateVariables('{{manager_email}}|{{nickname}}', { manager_email: '' })).toBe('|{{nickname}}');
  });
});

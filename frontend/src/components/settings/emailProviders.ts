/**
 * Providers offered in Settings > Email and the fields each one asks for.
 * Mirrors the @obilabs/email provider config schemas, which the backend uses to
 * validate a save; credentials are password fields and are never sent back.
 */

export type ProviderId = 'gmail-relay' | 'gmail-smtp' | 'resend' | 'ses' | 'sendgrid' | 'smtp';

export interface FieldDef {
  key: string;
  label: string;
  type: 'text' | 'email' | 'password' | 'number' | 'checkbox' | 'select';
  placeholder?: string;
  hint?: string;
  options?: Array<{ value: string; label: string }>;
  /** Only shown when this returns true for the current values. */
  when?: (values: Record<string, unknown>) => boolean;
}

export const PROVIDERS: Array<{ id: ProviderId; label: string; description: string; recommended?: boolean; fields: FieldDef[] }> = [
  {
    id: 'gmail-relay',
    label: 'Gmail Relay',
    description: 'Google Workspace SMTP relay. Sends from your own domain.',
    recommended: true,
    fields: [
      {
        key: 'mode',
        label: 'Sign-in',
        type: 'select',
        options: [
          { value: 'username-password', label: 'Workspace user and app password' },
          { value: 'ip-whitelist', label: "No sign-in (this server's IP is allowed in the relay)" },
        ],
      },
      { key: 'username', label: 'Workspace user', type: 'email', placeholder: 'mailer@yourdomain.com', when: (v) => v.mode !== 'ip-whitelist' },
      { key: 'appPassword', label: 'App password', type: 'password', hint: '16 characters, from the account\'s Google security settings.', when: (v) => v.mode !== 'ip-whitelist' },
    ],
  },
  {
    id: 'gmail-smtp',
    label: 'Gmail SMTP',
    description: 'A Gmail account with an app password.',
    fields: [
      { key: 'username', label: 'Gmail address', type: 'email', placeholder: 'you@gmail.com' },
      { key: 'appPassword', label: 'App password', type: 'password' },
    ],
  },
  {
    id: 'resend',
    label: 'Resend',
    description: 'Transactional email service.',
    fields: [
      { key: 'apiKey', label: 'API key', type: 'password', placeholder: 're_...' },
      { key: 'domain', label: 'Verified domain', type: 'text', placeholder: 'yourdomain.com' },
    ],
  },
  {
    id: 'ses',
    label: 'Amazon SES',
    description: 'AWS Simple Email Service.',
    fields: [
      { key: 'accessKeyId', label: 'Access key ID', type: 'password' },
      { key: 'secretAccessKey', label: 'Secret access key', type: 'password' },
      { key: 'region', label: 'Region', type: 'text', placeholder: 'us-east-1' },
    ],
  },
  {
    id: 'sendgrid',
    label: 'SendGrid',
    description: 'Twilio SendGrid.',
    fields: [{ key: 'apiKey', label: 'API key', type: 'password', placeholder: 'SG....' }],
  },
  {
    id: 'smtp',
    label: 'Custom SMTP',
    description: 'Any SMTP server.',
    fields: [
      { key: 'host', label: 'Server', type: 'text', placeholder: 'smtp.yourdomain.com' },
      { key: 'port', label: 'Port', type: 'number', placeholder: '587' },
      { key: 'secure', label: 'Use TLS from the start (port 465)', type: 'checkbox' },
      { key: 'username', label: 'Username', type: 'text', hint: 'Leave blank if the server does not ask for one.' },
      { key: 'password', label: 'Password', type: 'password' },
    ],
  },
];

export const DEFAULT_CONFIG: Record<ProviderId, Record<string, unknown>> = {
  'gmail-relay': { mode: 'username-password' },
  'gmail-smtp': {},
  resend: {},
  ses: { region: 'us-east-1' },
  sendgrid: {},
  smtp: { port: 587, secure: false },
};


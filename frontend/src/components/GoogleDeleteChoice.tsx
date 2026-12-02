/**
 * What happens in Google when someone is deleted in Helios. One component for the
 * single delete (table and user panel) and the bulk delete, so the three dialogs
 * cannot drift apart again: the bulk delete used to offer no choice at all and left
 * every account active in Google.
 */
import type { GoogleDeleteAction } from '../hooks/queries/useUsers';

interface Props {
  value: GoogleDeleteAction;
  onChange: (value: GoogleDeleteAction) => void;
  /** How many of the people being deleted have a Google account (bulk only). */
  googleCount?: number;
  name?: string;
}

const OPTIONS: Array<{ value: GoogleDeleteAction; title: string; body: string; tone?: 'warning' }> = [
  {
    value: 'delete',
    title: 'Delete in Google (recommended)',
    body: 'The account and its licence are removed. Google can restore it for 20 days; after that, mail and files that were not transferred are gone.',
  },
  {
    value: 'suspend',
    title: 'Suspend in Google',
    body: 'They cannot sign in. The licence stays assigned, so you are still billed for it.',
    tone: 'warning',
  },
  {
    value: 'keep',
    title: 'Leave the Google account active',
    body: 'They can still sign in to Gmail, Drive and Calendar. Only Helios forgets them.',
    tone: 'warning',
  },
];

export function GoogleDeleteChoice({ value, onChange, googleCount, name = 'googleAction' }: Props) {
  return (
    <div>
      <p>
        <strong>
          {googleCount === undefined
            ? 'What should happen in Google Workspace?'
            : `What should happen in Google Workspace to the ${googleCount} with a Google account?`}
        </strong>
      </p>
      <div className="delete-options" role="radiogroup" aria-label="What happens in Google Workspace">
        {OPTIONS.map((o) => (
          <label key={o.value} className={`delete-option ${value === o.value ? 'selected' : ''}`}>
            <input
              type="radio"
              name={name}
              value={o.value}
              checked={value === o.value}
              onChange={() => onChange(o.value)}
            />
            <div className="option-content">
              <strong>{o.title}</strong>
              <p className={o.tone === 'warning' ? 'warning-text' : undefined}>{o.body}</p>
            </div>
          </label>
        ))}
      </div>
    </div>
  );
}

/** One line for the result, from the action the server says it took. */
export function describeGoogleResult(action: GoogleDeleteAction): string {
  if (action === 'delete') return 'deleted in Google';
  if (action === 'suspend') return 'suspended in Google';
  return 'left active in Google';
}

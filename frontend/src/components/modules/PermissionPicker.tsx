import { shortScope, toggleFeature, type PermissionFeature } from './googlePermissions';
import './GooglePermissions.css';

/**
 * The setup screen's list of Google permissions, grouped by the feature that
 * needs them. Every feature starts ticked; "Connect and sync" cannot be
 * unticked. Unticking a feature shows what stops working without it.
 */
export function PermissionPicker({
  features,
  selected,
  onChange,
}: {
  features: PermissionFeature[];
  selected: Set<string>;
  onChange: (next: Set<string>) => void;
}) {
  return (
    <ul className="gperm-list" aria-label="Google permissions by feature">
      {features.map((f) => {
        const on = f.required || selected.has(f.id);
        const inputId = `gperm-${f.id}`;
        return (
          <li key={f.id} className={`gperm-item${on ? '' : ' is-off'}`}>
            <input
              id={inputId}
              type="checkbox"
              checked={on}
              disabled={f.required}
              onChange={() => onChange(toggleFeature(features, selected, f.id))}
            />
            <label htmlFor={inputId} className="gperm-body">
              <span className="gperm-name">
                {f.name}
                {f.required && <span className="gperm-badge">Required</span>}
                {f.opt_in && <span className="gperm-badge">Optional, off by default</span>}
              </span>
              <span className="gperm-does">{f.does}</span>
              {!on && f.without_it && <span className="gperm-note">Without it: {f.without_it}</span>}
              <span className="gperm-scopes">{f.scopes.map((s) => shortScope(s.scope)).join(', ')}</span>
            </label>
          </li>
        );
      })}
    </ul>
  );
}

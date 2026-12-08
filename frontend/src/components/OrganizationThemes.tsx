import { useCallback, useEffect, useMemo, useState } from 'react';
import { Check, Copy, Pencil, Plus, Trash2 } from 'lucide-react';
import {
  EMPTY_DRAFT,
  THEMES,
  draftProblems,
  encodeThemeCode,
  type CustomTheme,
  type ThemeChoice,
  type ThemeDraft,
} from '@obilabs/ui-foundation';
import { ThemeCodeField, ThemeEditorFields, ThemeSwatch } from '@obilabs/ui-foundation/react';
import { Modal } from './ui/Modal';
import { ConfirmDialog } from './ui/ConfirmDialog';
import { Badge } from './ui/Badge';
import { authFetch } from '../config/api';
import { errorText } from '../lib/errorText';
import { applyOrganizationTheme } from '../services/theme.service';
import './OrganizationThemes.css';

/** The shared builder's draft, plus which stored theme it edits (null = new). */
type Draft = ThemeDraft & { id: string | null };

/**
 * Settings > Organization > Themes. An administrator picks the colour the
 * whole organisation sees: a built-in theme or one of the organisation's own.
 * Each person picks light or dark for themselves, in the menu under their initials.
 */
export function OrganizationThemes() {
  const [themes, setThemes] = useState<CustomTheme[]>([]);
  const [orgTheme, setOrgTheme] = useState<string | null>(null);
  const [canManage, setCanManage] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [code, setCode] = useState('');
  const [removing, setRemoving] = useState<CustomTheme | null>(null);
  const [copied, setCopied] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await authFetch('/api/v1/themes');
      const body = await res.json().catch(() => null);
      if (!res.ok || !body?.success) throw new Error(errorText(body?.error, 'Could not load the themes'));
      setThemes(body.data.themes);
      setOrgTheme(body.data.organizationTheme);
      setCanManage(body.data.canManage);
      setLoadError(null);
      applyOrganizationTheme(body.data.organizationTheme, body.data.themes);
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : 'Could not load the themes');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  // The same rules the server applies on save, checked as the admin types.
  const problems = useMemo(() => (draft ? draftProblems(draft) : []), [draft]);

  const send = async (url: string, method: string, body?: unknown, fallback = 'Could not save the change') => {
    setSaving(true);
    setSaveError(null);
    const res = await authFetch(url, {
      method,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    }).catch(() => null);
    setSaving(false);
    if (!res?.ok) {
      setSaveError(errorText((await res?.json().catch(() => null))?.error, fallback));
      return false;
    }
    return true;
  };

  const save = async () => {
    if (!draft || problems.length) return;
    const body = { name: draft.name, accent: draft.accent };
    const ok = draft.id
      ? await send(`/api/v1/themes/${draft.id}`, 'PATCH', body, 'Could not save the theme')
      : await send('/api/v1/themes', 'POST', body, 'Could not save the theme');
    if (!ok) return;
    setDraft(null);
    load();
  };

  const importCode = async () => {
    if (!(await send('/api/v1/themes', 'POST', { code }, 'Could not add that theme'))) return;
    setImportOpen(false);
    setCode('');
    load();
  };

  const remove = async () => {
    if (!removing) return;
    if (!(await send(`/api/v1/themes/${removing.id}`, 'DELETE', undefined, 'Could not remove the theme'))) return;
    setRemoving(null);
    load();
  };

  const chooseForOrganization = async (key: string) => {
    if (await send('/api/v1/themes/organization', 'PUT', { theme: key })) load();
  };

  const copy = async (key: string, choice: ThemeChoice) => {
    try {
      await navigator.clipboard.writeText(encodeThemeCode(choice));
      setCopied(key);
      setTimeout(() => setCopied((c) => (c === key ? null : c)), 2000);
    } catch {
      setSaveError('Your browser did not allow copying. Select the code and copy it by hand.');
    }
  };

  const row = (key: string, name: string, choice: ThemeChoice, custom: CustomTheme | null) => {
    const inUse = orgTheme === key;
    return (
      <li key={key} className="org-theme-row">
        <ThemeSwatch choice={choice} size={20} />
        <div className="org-theme-name">
          <p>
            {name}
            {inUse && <Badge variant="purple">Organization theme</Badge>}
          </p>
          <p className="org-theme-detail">{custom ? custom.accent : 'Built in · the same in every ObiLabs product'}</p>
        </div>
        {canManage && !inUse && (
          <button type="button" className="btn-secondary" onClick={() => chooseForOrganization(key)}>
            <Check size={16} /> Use for the organization
          </button>
        )}
        <button type="button" className="btn-secondary" onClick={() => copy(key, choice)}>
          <Copy size={16} /> {copied === key ? 'Copied' : 'Copy code'}
        </button>
        {custom && canManage && (
          <>
            <button
              type="button"
              className="btn-secondary"
              onClick={() => {
                setSaveError(null);
                setDraft({ id: custom.id, name: custom.name, accent: custom.accent });
              }}
            >
              <Pencil size={16} /> Edit
            </button>
            {!inUse && (
              <button type="button" className="btn-secondary org-theme-remove" onClick={() => setRemoving(custom)}>
                <Trash2 size={16} /> Remove
              </button>
            )}
          </>
        )}
      </li>
    );
  };

  return (
    <div className="org-themes">
      <h3>Themes</h3>
      <p className="org-themes-intro">
        The organization's theme sets the color everyone sees. Each person chooses light or dark for themselves, in the
        menu under their initials. Every ObiLabs product offers the same built-in themes. To make another ObiLabs product match, copy a
        theme's code here and add it there.
      </p>

      {loadError && <p className="org-themes-error">{loadError}</p>}
      {saveError && !draft && !importOpen && <p className="org-themes-error">{saveError}</p>}

      <section className="org-themes-list">
        <h4>Built-in themes</h4>
        <ul>{THEMES.map((t) => row(t.id, t.name, t.id, null))}</ul>
      </section>

      <section className="org-themes-list">
        <div className="org-themes-list-head">
          <h4>Your organization's themes</h4>
          {canManage && (
            <div className="org-themes-actions">
              <button
                type="button"
                className="btn-secondary"
                onClick={() => {
                  setSaveError(null);
                  setImportOpen(true);
                }}
              >
                Add from a code
              </button>
              <button
                type="button"
                className="btn-primary"
                onClick={() => {
                  setSaveError(null);
                  setDraft({ ...EMPTY_DRAFT, id: null });
                }}
              >
                <Plus size={16} /> New theme
              </button>
            </div>
          )}
        </div>
        {loading ? (
          <p className="org-themes-empty">Loading…</p>
        ) : themes.length === 0 ? (
          <p className="org-themes-empty">
            No themes of your own yet.
            {canManage ? ' Create one, or add one from a code copied out of another ObiLabs product.' : ''}
          </p>
        ) : (
          <ul>{themes.map((t) => row(t.id, t.name, t, t))}</ul>
        )}
      </section>

      <Modal isOpen={draft !== null} onClose={() => setDraft(null)} title={draft?.id ? 'Edit theme' : 'New theme'} size="large">
        {draft && (
          <div className="org-themes-modal">
            <ThemeEditorFields value={draft} onChange={(next) => setDraft({ ...next, id: draft.id })} />
            {saveError && <p className="org-themes-error">{saveError}</p>}
            <div className="org-themes-modal-footer">
              <button type="button" className="btn-secondary" onClick={() => setDraft(null)}>
                Cancel
              </button>
              <button type="button" className="btn-primary" onClick={save} disabled={saving || problems.length > 0}>
                {draft.id ? 'Save' : 'Create theme'}
              </button>
            </div>
          </div>
        )}
      </Modal>

      <Modal isOpen={importOpen} onClose={() => setImportOpen(false)} title="Add a theme from a code">
        <div className="org-themes-modal">
          <p className="org-themes-intro">
            Paste a code copied from the Themes section of another ObiLabs product. It carries the theme's name and color,
            nothing else.
          </p>
          <ThemeCodeField value={code} onChange={setCode} />
          {saveError && <p className="org-themes-error">{saveError}</p>}
          <div className="org-themes-modal-footer">
            <button type="button" className="btn-secondary" onClick={() => setImportOpen(false)}>
              Cancel
            </button>
            <button type="button" className="btn-primary" onClick={importCode} disabled={saving || !code.trim()}>
              Add theme
            </button>
          </div>
        </div>
      </Modal>

      <ConfirmDialog
        isOpen={removing !== null}
        title={`Remove “${removing?.name ?? ''}”?`}
        message="It is taken off this list. Nobody sees it, because it is not the organization's theme. You can add it again from its code later."
        confirmText="Remove theme"
        variant="danger"
        onConfirm={remove}
        onCancel={() => setRemoving(null)}
      />
    </div>
  );
}

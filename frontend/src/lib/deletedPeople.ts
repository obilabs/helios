/** People deleted in Helios (/organization/deleted-people). */
import type { AuditLog } from '@obilabs/core';
import { api, apiPage } from '../config/api';
import type { PersonNotice } from './people';

const BASE = '/api/v1/organization/deleted-people';

export interface LinkedAccount {
  source: 'google_workspace' | 'microsoft_365';
  email: string | null;
  /** What Helios saw last. */
  state: string;
  last_seen_at: string | null;
}

export interface DeletedPerson {
  id: string;
  person_type: string;
  first_name: string | null;
  last_name: string | null;
  email: string | null;
  deleted_at: string;
  deleted_reason: string | null;
  deleted_by_name: string | null;
  hold: { reason: string; held_at: string; held_by_name: string | null } | null;
  linked_accounts: LinkedAccount[];
}

export interface DeletedPersonDetails extends DeletedPerson {
  preferred_name: string | null;
  job_title_name: string | null;
  department: string | null;
  location: string | null;
  employment_type_name: string | null;
  work_phone: string | null;
  mobile_phone: string | null;
  employee_id: string | null;
  start_date: string | null;
  end_date: string | null;
  created_at: string;
  manager_name: string | null;
  last_snapshot_at: string | null;
  recordings: number;
  notices: PersonNotice[];
  erase: {
    /** Whether the caller may erase and hold: owners only. */
    allowed: boolean;
    confirm_with: string;
    /** Linked accounts Helios does not know to be deleted at Google or Microsoft. */
    accounts_left: LinkedAccount[];
  };
}

export const PROVIDER = { google_workspace: 'Google Workspace', microsoft_365: 'Microsoft 365' } as const;

export const nameOf = (p: Pick<DeletedPerson, 'first_name' | 'last_name' | 'email'>): string =>
  [p.first_name, p.last_name].filter(Boolean).join(' ') || p.email || 'No name';

const one = (id: string) => `${BASE}/${encodeURIComponent(id)}`;
const query = (values: Record<string, string | null>) =>
  new URLSearchParams(Object.entries(values).filter((e): e is [string, string] => !!e[1])).toString();

export const listDeletedPeople = (search: string, cursor: string | null = null) =>
  apiPage<DeletedPerson>(`${BASE}?${query({ limit: '50', search, cursor })}`);
export const readDeletedPerson = (id: string) => api<DeletedPersonDetails>(one(id));
export const readDeletedPersonLog = (id: string, cursor: string | null = null) =>
  apiPage<AuditLog>(`${one(id)}/logs?${query({ limit: '25', cursor })}`);
export const holdPerson = (id: string, reason: string) => api<DeletedPerson>(`${one(id)}/hold`, { method: 'PUT', json: { reason } });
export const releasePerson = (id: string) => api<void>(`${one(id)}/hold`, { method: 'DELETE' });

/** `leaveAccounts`: the admin was told which accounts stay at Google or Microsoft. */
export const erasePerson = (id: string, confirm: string, leaveAccounts: boolean) =>
  api<{ id: string; erased_at: string; files_left: number }>(`${one(id)}/erase`, {
    method: 'POST', json: { confirm, ...(leaveAccounts && { linked_accounts: 'leave' }) },
  });

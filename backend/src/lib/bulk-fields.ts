/**
 * The fields of a bulk operation's rows: the columns of its CSV file, and the
 * same names in the JSON items the bulk routes take and store. The template a
 * person downloads, the check of an uploaded file and the refusal of an old
 * name all read this one list.
 */
import type { ValidationRule } from '../services/csv-parser.service.js';
import { retiredJobTitleHeader } from './job-title.js';

/** The most rows an update answered at once (POST /bulk/sync/users) takes; longer lists are queued. */
export const MAX_ROWS_AT_ONCE = 100;

interface BulkColumn extends Pick<ValidationRule, 'required' | 'type'> {
  name: string;
  /** The value in the template's example row. */
  example: string;
}

const EMAIL = { name: 'email', required: true, type: 'email' } as const;
const MEMBERSHIP = (group: string, person: string): BulkColumn[] => [
  { name: 'group_email', required: true, type: 'email', example: group },
  { name: 'person_email', required: true, type: 'email', example: person },
];

const COLUMNS: Readonly<Record<string, readonly BulkColumn[]>> = {
  user_update: [
    { ...EMAIL, example: 'john.doe@example.com' },
    { name: 'first_name', example: 'John' },
    { name: 'last_name', example: 'Doe' },
    { name: 'department', example: 'Engineering' },
    { name: 'job_title_name', example: 'Senior Developer' },
    { name: 'organizational_unit', example: '/Engineering' },
    { name: 'action', example: 'update' },
  ],
  user_create: [
    { ...EMAIL, example: 'jane.smith@example.com' },
    { name: 'first_name', required: true, example: 'Jane' },
    { name: 'last_name', required: true, example: 'Smith' },
    { name: 'password', example: 'Welcome123!' },
    { name: 'department', example: 'Marketing' },
    { name: 'job_title_name', example: 'Marketing Manager' },
    { name: 'organizational_unit', example: '/Marketing' },
  ],
  group_membership_add: MEMBERSHIP('engineering-team@example.com', 'john.doe@example.com'),
  group_membership_remove: MEMBERSHIP('old-team@example.com', 'jane.smith@example.com'),
  user_suspend: [{ ...EMAIL, example: 'inactive.user@example.com' }],
  user_delete: [{ ...EMAIL, example: 'old.user@example.com' }, { name: 'action', example: 'delete' }],
};

const columnsOf = (operationType: string): readonly BulkColumn[] =>
  Object.hasOwn(COLUMNS, operationType) ? COLUMNS[operationType] : [];

/** The CSV template of an operation: its header row and one example, or '' when there is none. */
export function bulkTemplate(operationType: string): string {
  const columns = columnsOf(operationType);
  return columns.length === 0 ? '' : `${columns.map((c) => c.name).join(',')}\n${columns.map((c) => c.example).join(',')}`;
}

/** What each column of an uploaded file must hold. */
export function bulkValidationRules(operationType: string): ValidationRule[] {
  return columnsOf(operationType).map(({ name, required, type }) => ({ field: name, required, type }));
}

/**
 * Columns whose name changed, with the other names they were read under. Any
 * way of writing the new name (`firstName`, `First Name`, `FIRST-NAME`) counts
 * as an old one too: only the exact name is read.
 */
const RENAMED_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  first_name: ['given_name'],
  last_name: ['family_name'],
  organizational_unit: ['org_unit_path'],
  group_email: [],
  person_email: ['user_email'],
};
const bare = (header: string): string => header.toLowerCase().replace(/[\s_-]/g, '');

/**
 * The columns of an uploaded file that this operation no longer reads under
 * that name, as the file wrote them, each with the name to use. Such a file is
 * refused: dropping the column would leave people with blank fields.
 */
export function retiredBulkHeaders(operationType: string, headers: readonly string[] = []): Array<{ header: string; use: string }> {
  const columns = columnsOf(operationType).map((c) => c.name);
  const title = columns.includes('job_title_name') ? retiredJobTitleHeader(headers) : null;
  return headers.flatMap((header) => {
    if (header === title) return [{ header, use: 'job_title_name' }];
    const use = columns.find((name) => name !== header
      && RENAMED_COLUMNS[name]?.concat(name).some((old) => bare(old) === bare(header)));
    return use ? [{ header, use }] : [];
  });
}

/** Old names of an item's fields (a row of `items` or a saved template) and the name to use. */
export const RETIRED_ITEM_FIELDS: Readonly<Record<string, string>> = {
  firstName: 'first_name',
  lastName: 'last_name',
  organizationalUnit: 'organizational_unit',
  managerEmail: 'manager_email',
  googleWorkspaceId: 'google_workspace_id',
  userId: 'person_id',
  userEmail: 'person_email',
  groupId: 'group_id',
  groupEmail: 'group_email',
  groupName: 'group_name',
  memberType: 'member_type',
};

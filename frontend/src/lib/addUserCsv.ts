/**
 * The CSV file of the Add User screen: its columns, its template and how a
 * file is read. The columns are those of the bulk upload's `user_create`
 * (backend lib/bulk-fields.ts) and the role; backend
 * add-user-csv-names.test.ts fails when a name differs from that list.
 */
export const ADD_USER_CSV_COLUMNS = [
  { name: 'email', required: true, examples: ['john.doe@example.com', 'jane.smith@example.com'] },
  { name: 'first_name', required: true, examples: ['John', 'Jane'] },
  { name: 'last_name', required: true, examples: ['Doe', 'Smith'] },
  { name: 'role', required: false, examples: ['user', 'manager'] },
  { name: 'department', required: false, examples: ['Engineering', 'Sales'] },
  { name: 'job_title_name', required: false, examples: ['Software Engineer', 'Sales Manager'] },
] as const;

export type AddUserCsvColumn = (typeof ADD_USER_CSV_COLUMNS)[number]['name'];
export type AddUserCsvRow = Record<AddUserCsvColumn, string>;

export const ADD_USER_CSV_TEMPLATE = [
  ADD_USER_CSV_COLUMNS.map((c) => c.name).join(','),
  ...[0, 1].map((row) => ADD_USER_CSV_COLUMNS.map((c) => c.examples[row]).join(',')),
].join('\n');

/** Other names these columns were read under before. */
const OLD_COLUMNS: Partial<Record<AddUserCsvColumn, readonly string[]>> = {
  email: ['email_address'],
  first_name: ['given_name'],
  last_name: ['family_name'],
  department: ['dept'],
  job_title_name: ['position', 'title', 'job_title', 'job_title_id'], // vocabulary-allow: the old columns, refused
};
const bare = (header: string): string => header.toLowerCase().replace(/[\s_-]/g, '');

/** The name to use for a header this file is no longer read under, or null. Any other way of writing the name counts too. */
function renamedColumn(header: string): AddUserCsvColumn | null {
  const column = ADD_USER_CSV_COLUMNS.find(({ name }) => name !== header
    && [name, ...(OLD_COLUMNS[name] ?? [])].some((old) => bare(old) === bare(header)));
  return column?.name ?? null;
}

/**
 * The people in a file. A file with an old column name is refused, as the bulk
 * upload refuses it: a column that is not read would leave a field blank.
 */
export function parseAddUserCsv(content: string): AddUserCsvRow[] {
  const lines = content.split('\n').filter((line) => line.trim());
  if (lines.length < 2) {
    throw new Error('CSV must have at least a header row and one data row');
  }
  const headers = lines[0].replace(/^\uFEFF/, '').split(',').map((h) => h.trim());
  for (const header of headers) {
    const use = renamedColumn(header);
    if (use) throw new Error(`The column "${header}" is no longer read. Name it ${use}.`);
  }
  if (ADD_USER_CSV_COLUMNS.some((c) => c.required && !headers.includes(c.name))) {
    throw new Error(`CSV must include email, first_name and last_name columns. Found headers: ${headers.join(', ')}`);
  }
  return lines.slice(1)
    .map((line) => line.split(','))
    .filter((values) => values.length >= headers.length)
    .map((values) => {
      const cell = (name: AddUserCsvColumn): string => (values[headers.indexOf(name)] ?? '').trim().replace(/^["']|["']$/g, '');
      return {
        email: cell('email'),
        first_name: cell('first_name'),
        last_name: cell('last_name'),
        role: cell('role') || 'user',
        department: cell('department'),
        job_title_name: cell('job_title_name'),
      };
    });
}

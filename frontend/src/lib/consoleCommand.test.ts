import { describe, it, expect } from 'vitest';
import { tokenizeCommand, normalizeCommandWords, isKnownCommandWord, isConfirmed, buildUserUpdate, retiredFlag, splitOrgUnitPath, formatLastLogin, parseSchemaCreate } from './consoleCommand';

describe('tokenizeCommand', () => {
  it('splits on whitespace and ignores repeated spaces', () => {
    expect(tokenizeCommand('list   users  --status=active')).toEqual(['list', 'users', '--status=active']);
  });

  it('keeps a double-quoted flag value with spaces as one argument', () => {
    expect(tokenizeCommand('create group sales@x.test --name="Sales Team"')).toEqual([
      'create',
      'group',
      'sales@x.test',
      '--name=Sales Team',
    ]);
  });

  it('keeps a single-quoted JSON body intact, inner double quotes included', () => {
    expect(tokenizeCommand(`api POST /api/v1/x '{"name":"Cli Dept"}'`)).toEqual([
      'api',
      'POST',
      '/api/v1/x',
      '{"name":"Cli Dept"}',
    ]);
  });

  it('keeps an unquoted JSON body without spaces intact', () => {
    expect(tokenizeCommand('api POST /x {"name":"A"}')).toEqual(['api', 'POST', '/x', '{"name":"A"}']);
  });

  it('honours escaped quotes inside double quotes', () => {
    expect(tokenizeCommand('gw vacation set a@x.test --message="Back \\"soon\\""')).toEqual([
      'gw',
      'vacation',
      'set',
      'a@x.test',
      '--message=Back "soon"',
    ]);
  });

  it('produces an empty argument for an empty quoted string', () => {
    expect(tokenizeCommand('update user a@x.test --job-title=""')).toEqual(['update', 'user', 'a@x.test', '--job-title=']);
  });

  it('treats an unclosed quote as running to the end of the line', () => {
    expect(tokenizeCommand('create group g@x.test --name="Sales Team')).toEqual(['create', 'group', 'g@x.test', '--name=Sales Team']);
  });

  it('returns nothing for a blank line', () => {
    expect(tokenizeCommand('   ')).toEqual([]);
  });
});

describe('normalizeCommandWords', () => {
  it('lower-cases the command words only', () => {
    expect(normalizeCommandWords(['LIST', 'Users', '--Status=Active'])).toEqual(['list', 'users', '--Status=Active']);
  });

  it('never changes an email, a path or a value', () => {
    expect(normalizeCommandWords(['GET', 'USER', 'Jane.Doe@X.test'])).toEqual(['get', 'user', 'Jane.Doe@X.test']);
    expect(normalizeCommandWords(['api', 'GET', '/api/v1/Users'])).toEqual(['api', 'get', '/api/v1/Users']);
    expect(normalizeCommandWords(['gw', 'orgunits', 'get', '/Sales/EMEA'])).toEqual(['gw', 'orgunits', 'get', '/Sales/EMEA']);
  });

  it('handles the helios prefix', () => {
    expect(normalizeCommandWords(['Helios', 'GW', 'Users', 'LIST', 'Extra'])).toEqual(['helios', 'gw', 'users', 'list', 'Extra']);
  });
});

describe('isKnownCommandWord', () => {
  it('accepts every documented entry point', () => {
    for (const w of ['list', 'create', 'revoke', 'gw', 'm365', 'password', 'pwd', 'api']) {
      expect(isKnownCommandWord(w)).toBe(true);
    }
    expect(isKnownCommandWord('frobnicate')).toBe(false);
  });
});


describe('isConfirmed', () => {
  it('is true for --confirm and --confirm=true only', () => {
    expect(isConfirmed({ confirm: '' })).toBe(true);
    expect(isConfirmed({ confirm: 'true' })).toBe(true);
    expect(isConfirmed({})).toBe(false);
    expect(isConfirmed({ confirm: 'false' })).toBe(false);
  });
});

describe('buildUserUpdate', () => {
  it('reports no fields when nothing recognised was given', () => {
    expect(buildUserUpdate({ colour: 'blue' }).fields).toEqual([]);
  });

  it('builds the name and org unit', () => {
    expect(buildUserUpdate({ firstName: 'Ada', ou: '/Staff' })).toEqual({
      body: { name: { givenName: 'Ada' }, orgUnitPath: '/Staff' },
      fields: ['first name', 'org unit'],
    });
  });

  it('edits the primary organization entry and keeps its other fields', () => {
    const existing = [
      { title: 'Old', department: 'Eng', costCenter: 'C1', primary: true }, // vocabulary-allow: Google's organizations[] field
      { title: 'Side', primary: false },
    ];
    const out = buildUserUpdate({ 'job-title': 'New' }, existing);
    expect(out.fields).toEqual(['job title']);
    expect(out.body.organizations).toEqual([
      { title: 'New', department: 'Eng', costCenter: 'C1', primary: true }, // vocabulary-allow: Google's organizations[] field
      { title: 'Side', primary: false },
    ]);
    expect(existing[0].title).toBe('Old');
  });

  it('creates a primary entry when the user has none', () => {
    expect(buildUserUpdate({ department: 'Ops' }).body.organizations).toEqual([{ primary: true, department: 'Ops' }]);
  });
});

describe('splitOrgUnitPath', () => {
  it('splits a path into parent and name', () => {
    expect(splitOrgUnitPath('/Staff/Sales')).toEqual({ parent: '/Staff', name: 'Sales' });
    expect(splitOrgUnitPath('/Sales')).toEqual({ parent: '/', name: 'Sales' });
    expect(splitOrgUnitPath('/Sales/')).toEqual({ parent: '/', name: 'Sales' });
  });

  it('rejects a path that is not absolute or has no name', () => {
    expect(splitOrgUnitPath('Sales')).toBeNull();
    expect(splitOrgUnitPath('/')).toBeNull();
    expect(splitOrgUnitPath(undefined)).toBeNull();
  });
});

describe('formatLastLogin', () => {
  it('shows Never for a user who has not signed in', () => {
    expect(formatLastLogin('1970-01-01T00:00:00.000Z')).toBe('Never');
    expect(formatLastLogin(0)).toBe('Never');
    expect(formatLastLogin(null)).toBe('Never');
    expect(formatLastLogin('')).toBe('Never');
    expect(formatLastLogin('not a date')).toBe('Never');
  });

  it('formats a real sign-in time', () => {
    const value = '2026-11-25T17:34:00.000Z';
    expect(formatLastLogin(value)).toBe(new Date(value).toLocaleString());
  });
});

describe('parseSchemaCreate', () => {
  it('reads the documented form: the first word is the schema name, the rest are fields', () => {
    expect(parseSchemaCreate(['HR', 'employeeId:STRING'])).toEqual({
      schemaName: 'HR',
      fields: [{ fieldName: 'employeeId', fieldType: 'STRING' }],
    });
  });

  it('keeps every field, and never takes a field for the schema name', () => {
    expect(parseSchemaCreate(['HR', 'employeeId:STRING', 'budgetCode:STRING', 'startDate:DATE'])).toEqual({
      schemaName: 'HR',
      fields: [
        { fieldName: 'employeeId', fieldType: 'STRING' },
        { fieldName: 'budgetCode', fieldType: 'STRING' },
        { fieldName: 'startDate', fieldType: 'DATE' },
      ],
    });
  });

  it('defaults the type to STRING, upper-cases it, and reads :multi', () => {
    expect(parseSchemaCreate(['HR', 'nickname', 'age:int64', 'certifications:STRING:multi'])?.fields).toEqual([
      { fieldName: 'nickname', fieldType: 'STRING' },
      { fieldName: 'age', fieldType: 'INT64' },
      { fieldName: 'certifications', fieldType: 'STRING', multiValued: true },
    ]);
  });

  it('does not read a flag as the name or as a field, wherever it is typed', () => {
    const expected = { schemaName: 'HR', fields: [{ fieldName: 'employeeId', fieldType: 'STRING' }] };
    expect(parseSchemaCreate(['HR', 'employeeId:STRING', '--display=Human Resources'])).toEqual(expected);
    expect(parseSchemaCreate(['--display=Human Resources', 'HR', 'employeeId:STRING'])).toEqual(expected);
  });

  it('is null when the name or the fields are missing', () => {
    expect(parseSchemaCreate([])).toBeNull();
    expect(parseSchemaCreate(['HR'])).toBeNull();
    expect(parseSchemaCreate(['HR', '--display=Human Resources'])).toBeNull();
    expect(parseSchemaCreate(['--display=Human Resources'])).toBeNull();
  });
});

describe('retiredFlag', () => {
  it('refuses the old job title flags and names the one to use', () => {
    expect(retiredFlag(['update', 'user', 'a@x.test', '--jobTitle=Lead'])).toEqual({ flag: '--jobTitle', use: '--job-title' }); // vocabulary-allow: the retired flag
    expect(retiredFlag(['gw', 'users', 'update', 'a@x.test', '--title=Lead'])).toEqual({ flag: '--title', use: '--job-title' });
  });

  it('refuses the old mobile phone flag of m365 users update', () => {
    expect(retiredFlag(['m365', 'users', 'update', 'a@x.test', '--mobilePhone=5'])).toEqual({ flag: '--mobilePhone', use: '--mobile-phone' }); // vocabulary-allow: the retired flag
    expect(retiredFlag(['m365', 'users', 'update', 'a@x.test', '--mobile-phone=5'])).toBeNull();
  });

  it('accepts --job-title and ignores values that only look like the old flag', () => {
    expect(retiredFlag(['update', 'user', 'a@x.test', '--job-title=Lead'])).toBeNull();
    expect(retiredFlag(['update', 'user', 'a@x.test', '--department=--title'])).toBeNull();
  });
});

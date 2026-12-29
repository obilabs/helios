import { describe, expect, it } from 'vitest';
import { ADD_USER_CSV_TEMPLATE, parseAddUserCsv } from './addUserCsv';

const ROW = { email: 'pat@example.test', first_name: 'Pat', last_name: 'Lee', role: 'manager', department: 'Research', job_title_name: 'Engineer' };

describe('the CSV file of the Add User screen', () => {
  it('has the columns of the bulk upload, and its own template can be read', () => {
    expect(ADD_USER_CSV_TEMPLATE.split('\n')[0]).toBe('email,first_name,last_name,role,department,job_title_name');
    expect(parseAddUserCsv(ADD_USER_CSV_TEMPLATE)).toEqual([
      { email: 'john.doe@example.com', first_name: 'John', last_name: 'Doe', role: 'user', department: 'Engineering', job_title_name: 'Software Engineer' },
      { email: 'jane.smith@example.com', first_name: 'Jane', last_name: 'Smith', role: 'manager', department: 'Sales', job_title_name: 'Sales Manager' },
    ]);
  });

  it('reads the columns in any order, and a column left out is blank', () => {
    expect(parseAddUserCsv('last_name,job_title_name,email,department,role,first_name\r\n"Lee",Engineer,pat@example.test,Research,manager,Pat\r\n')).toEqual([ROW]);
    expect(parseAddUserCsv('email,first_name,last_name\npat@example.test,Pat,Lee')).toEqual([{ ...ROW, role: 'user', department: '', job_title_name: '' }]);
  });

  it.each([
    ['firstName', 'first_name'], ['firstname', 'first_name'], ['given_name', 'first_name'], ['First Name', 'first_name'], ['lastName', 'last_name'], ['family_name', 'last_name'],
    ['Email', 'email'], ['email_address', 'email'], ['dept', 'department'], ['position', 'job_title_name'], ['title', 'job_title_name'],
  ])('the old column %s is refused and the new name given', (old, name) => {
    expect(() => parseAddUserCsv(`email,first_name,last_name,${old}\na@example.test,A,B,C`)).toThrow(`The column "${old}" is no longer read. Name it ${name}.`);
  });

  it('says what is missing', () => {
    expect(() => parseAddUserCsv('email,first_name\na@example.test,A')).toThrow('CSV must include email, first_name and last_name columns. Found headers: email, first_name');
    expect(() => parseAddUserCsv('email,first_name,last_name')).toThrow('CSV must have at least a header row and one data row');
  });
});

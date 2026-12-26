/**
 * The CSV file of the Add User screen has the columns of the bulk upload that
 * creates people (lib/bulk-fields.ts), and the role: one set of names, so a
 * file made for one is read by the other.
 */
import { it, expect } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { bulkTemplate } from '../lib/bulk-fields.js';

it('Add User reads the column names of the bulk upload', () => {
  const screen = readFileSync('../frontend/src/lib/addUserCsv.ts', 'utf8');
  const columns = [...screen.matchAll(/^ {2}\{ name: '(\w+)', required: (true|false)/gm)].map(([, name, required]) => ({ name, required: required === 'true' }));
  expect(columns.filter((c) => c.required).map((c) => c.name)).toEqual(['email', 'first_name', 'last_name']);
  const bulk = bulkTemplate('user_create').split('\n')[0].split(',');
  expect(columns.map((c) => c.name).filter((name) => !bulk.includes(name))).toEqual(['role']);
});

/**
 * Google Reports API items about app access become rows Helios keeps:
 * access requests, refused sign-ins, an admin's decision on an app, and changes
 * to the workspace setting for apps nobody has configured.
 */
import { describe, it, expect } from '@jest/globals';
import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { mapReportItem, mapUnconfiguredAppsValue } from '../lib/app-access-events.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const F = JSON.parse(readFileSync(join(HERE, 'fixtures', 'google-app-access-events.json'), 'utf8'));
const CLIENT = '100000000001-example.apps.googleusercontent.com';

describe('mapReportItem', () => {
  it('maps an access request with Google’s risk for each permission', () => {
    const rows = mapReportItem('token', F.request);
    expect(rows).toEqual([{
      source: 'token',
      eventName: 'request',
      occurredAt: '2026-11-30T10:26:38.789Z',
      actorEmail: 'pat@example.test',
      actorProfileId: '100000000000000000001',
      actorCallerType: 'USER',
      clientId: CLIENT,
      appName: 'Example Meetings',
      orgUnit: null,
      oldValue: null,
      newValue: null,
      scopes: ['https://www.googleapis.com/auth/userinfo.profile', 'https://www.googleapis.com/auth/userinfo.email'],
      scopeRisk: {
        'https://www.googleapis.com/auth/userinfo.profile': 'LOW',
        'https://www.googleapis.com/auth/userinfo.email': 'LOW',
      },
      googleEventKey: 'token:2026-11-30T10:26:38.789Z:-5161806832894649618:request',
      raw: F.request,
    }]);
  });

  it('maps a refused sign-in with the reason Google gives', () => {
    const [row] = mapReportItem('token', F.deny);
    expect(row).toMatchObject({ eventName: 'deny', actorEmail: 'pat@example.test', clientId: CLIENT, newValue: 'SCOPE_BLOCK', scopeRisk: null });
  });

  it('keeps only the decision from an admin item and records who made it', () => {
    const rows = mapReportItem('admin', F.changeAppAccess);
    expect(rows).toEqual([expect.objectContaining({
      source: 'admin',
      eventName: 'CHANGE_APP_ACCESS',
      actorEmail: 'admin@example.test',
      clientId: CLIENT,
      appName: 'Example Meetings',
      orgUnit: 'Example Org',
      oldValue: 'Unconfigured',
      newValue: 'Limited',
      googleEventKey: 'admin:2026-11-30T11:16:06.037Z:-2312785144443151459:CHANGE_APP_ACCESS',
    })]);
  });

  it('maps a change to the setting for unconfigured apps', () => {
    const rows = mapReportItem('admin', F.changeUnconfigured);
    expect(rows).toEqual([expect.objectContaining({
      eventName: 'CHANGE_UNCONFIGURED_APPS_ACCESS', clientId: null, orgUnit: 'Example Org', oldValue: "Don't Allow", newValue: 'Allow',
    })]);
  });

  it('ignores events it does not keep and items without an id', () => {
    expect(mapReportItem('token', { ...F.request, events: [{ name: 'authorize', parameters: [] }] })).toEqual([]);
    expect(mapReportItem('token', { ...F.request, id: undefined })).toEqual([]);
  });

  it('gives the same key whether or not other events are in the item', () => {
    // A filtered read can return the item with fewer events; the key must not move.
    const alone = { ...F.changeAppAccess, events: [F.changeAppAccess.events[1]] };
    expect(mapReportItem('admin', alone)[0].googleEventKey).toBe(mapReportItem('admin', F.changeAppAccess)[0].googleEventKey);
  });

  it('keeps a row when Google gives no actor email', () => {
    const [row] = mapReportItem('admin', { ...F.changeAppAccess, actor: { callerType: 'KEY', key: 'x' } });
    expect(row).toMatchObject({ actorEmail: null, actorCallerType: 'KEY', eventName: 'CHANGE_APP_ACCESS' });
  });
});

describe('mapUnconfiguredAppsValue', () => {
  it('reads the values Google writes', () => {
    expect(mapUnconfiguredAppsValue('Allow')).toBe('allow');
    expect(mapUnconfiguredAppsValue("Don't Allow")).toBe('block');
  });

  it('does not guess a value it has not seen', () => {
    expect(mapUnconfiguredAppsValue('Something new')).toBe('other');
    expect(mapUnconfiguredAppsValue(null)).toBe('other');
  });
});

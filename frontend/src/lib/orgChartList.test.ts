import { describe, it, expect } from 'vitest';
import {
  countPeople,
  flattenPeople,
  groupByManager,
  isPlaceholderRoot,
  reportsToLine,
  NO_MANAGER_KEY,
  NO_MANAGER_LABEL,
  PLACEHOLDER_ROOT_ID,
} from './orgChartList';

interface Node {
  person_id: string;
  name: string;
  email: string;
  direct_reports: Node[];
}

const p = (userId: string, name: string, directReports: Node[] = []): Node => ({
  person_id: userId,
  name,
  email: `${userId}@example.test`,
  direct_reports: directReports,
});

// Shaped like the trial tenant: several people with no manager, so the API
// wraps them in its placeholder root.
const tree = (): Node =>
  p(PLACEHOLDER_ROOT_ID, 'Organization', [
    p('mike', 'Michael Agu', [
      p('marcus', 'Marcus Chen', [p('leah', 'Leah Novak'), p('sam', 'Sam Okafor'), p('tomas', 'Tomás Ortega')]),
      p('hana', 'Hana Brooks'),
      p('priya', 'Priya Raman', [p('ava', 'Ava Lin')]),
      p('nia', 'Nia Adeyemi'),
    ]),
    p('admin', 'Claude Test Admin'),
    p('newhire', 'Test Newhire'),
  ]);

describe('flattenPeople', () => {
  it('leaves out the placeholder root', () => {
    const people = flattenPeople(tree());
    expect(people.map((x) => x.node.person_id)).not.toContain(PLACEHOLDER_ROOT_ID);
    expect(people.map((x) => x.node.name)).not.toContain('Organization');
  });

  it('records who each person reports to from the tree', () => {
    const byId = new Map(flattenPeople(tree()).map((x) => [x.node.person_id, x]));
    expect(byId.get('leah')).toMatchObject({ reports_to_id: 'marcus', managerName: 'Marcus Chen' });
    expect(byId.get('ava')).toMatchObject({ reports_to_id: 'priya', managerName: 'Priya Raman' });
    expect(byId.get('marcus')).toMatchObject({ reports_to_id: 'mike', managerName: 'Michael Agu' });
  });

  it('treats children of the placeholder root as having no manager', () => {
    const byId = new Map(flattenPeople(tree()).map((x) => [x.node.person_id, x]));
    for (const id of ['mike', 'admin', 'newhire']) {
      expect(byId.get(id)).toMatchObject({ reports_to_id: null, managerName: null });
    }
  });

  it('keeps a real single root as a person with no manager', () => {
    const people = flattenPeople(p('ceo', 'Only Boss', [p('a', 'A Person')]));
    expect(people).toHaveLength(2);
    expect(people[0]).toMatchObject({ reports_to_id: null });
    expect(people[1]).toMatchObject({ reports_to_id: 'ceo', managerName: 'Only Boss' });
  });

  it('returns nothing for a missing tree and survives a repeated person', () => {
    expect(flattenPeople(null)).toEqual([]);
    const shared = p('x', 'X');
    expect(flattenPeople(p('r', 'R', [shared, shared]))).toHaveLength(2);
  });
});

describe('countPeople', () => {
  it('counts people only, so the header and the list agree', () => {
    expect(countPeople(tree())).toBe(11);
    expect(countPeople(tree())).toBe(flattenPeople(tree()).length);
  });
});

describe('isPlaceholderRoot', () => {
  it('matches only the placeholder id', () => {
    expect(isPlaceholderRoot({ person_id: PLACEHOLDER_ROOT_ID })).toBe(true);
    expect(isPlaceholderRoot({ person_id: 'mike' })).toBe(false);
  });
});

describe('reportsToLine', () => {
  it('names the manager, or says none is set', () => {
    expect(reportsToLine('Marcus Chen')).toBe('Reports to Marcus Chen');
    expect(reportsToLine(null)).toBe(NO_MANAGER_LABEL);
    expect(NO_MANAGER_LABEL).toBe('No manager set');
  });
});

describe('groupByManager', () => {
  it('groups by manager, sorted by manager name, with "No manager set" last', () => {
    const groups = groupByManager(flattenPeople(tree()));
    expect(groups.map((g) => g.label)).toEqual([
      'Reports to Marcus Chen',
      'Reports to Michael Agu',
      'Reports to Priya Raman',
      'No manager set',
    ]);
    expect(groups[groups.length - 1].key).toBe(NO_MANAGER_KEY);
  });

  it('sorts people by name inside a group and puts everyone in exactly one group', () => {
    const groups = groupByManager(flattenPeople(tree()));
    const mike = groups.find((g) => g.reports_to_id === 'mike')!;
    expect(mike.people.map((x) => x.node.name)).toEqual(['Hana Brooks', 'Marcus Chen', 'Nia Adeyemi', 'Priya Raman']);
    const none = groups.find((g) => g.key === NO_MANAGER_KEY)!;
    expect(none.people.map((x) => x.node.name)).toEqual(['Claude Test Admin', 'Michael Agu', 'Test Newhire']);
    expect(groups.reduce((n, g) => n + g.people.length, 0)).toBe(11);
  });

  it('keeps two managers with the same name apart and labels them by email', () => {
    const t = p(PLACEHOLDER_ROOT_ID, 'Organization', [
      p('s1', 'Sam Lee', [p('a', 'Alpha')]),
      p('s2', 'Sam Lee', [p('b', 'Bravo')]),
    ]);
    const labels = groupByManager(flattenPeople(t)).map((g) => g.label);
    expect(labels).toContain('Reports to Sam Lee (s1@example.test)');
    expect(labels).toContain('Reports to Sam Lee (s2@example.test)');
  });

  it('works on a filtered subset (search or department filter)', () => {
    const subset = flattenPeople(tree()).filter((x) => x.node.person_id === 'leah');
    const groups = groupByManager(subset);
    expect(groups).toHaveLength(1);
    expect(groups[0].label).toBe('Reports to Marcus Chen');
  });
});

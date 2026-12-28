// Pure helpers for the Org Chart list view.
//
// The org-chart API returns a tree. When the organisation has more than one
// person at the top, the tree is wrapped in a placeholder root
// (person_id 'root', name 'Organization') that is not a person. These helpers
// flatten the tree into people, skip that placeholder, record who each person
// reports to, and group people by manager so the list shows real reporting
// lines instead of depth names.

/** The id the API gives the placeholder root that wraps several top-level people. */
export const PLACEHOLDER_ROOT_ID = 'root';

export interface OrgTreeNode<T extends OrgTreeNode<T>> {
  person_id: string;
  name: string;
  email: string;
  direct_reports: T[];
}

export interface ListPerson<T> {
  node: T;
  reports_to_id: string | null;
  managerName: string | null;
  managerEmail: string | null;
}

export interface ReportingGroup<T> {
  /** Stable key: the manager's id, or NO_MANAGER_KEY. */
  key: string;
  reports_to_id: string | null;
  label: string;
  people: ListPerson<T>[];
}

export const NO_MANAGER_KEY = '__no-manager__';
export const NO_MANAGER_LABEL = 'No manager set';

export function isPlaceholderRoot(node: { person_id: string }): boolean {
  return node.person_id === PLACEHOLDER_ROOT_ID;
}

/**
 * Every person in the tree, in tree order, with the person they report to.
 * The placeholder root is left out, and its children count as having no manager.
 */
export function flattenPeople<T extends OrgTreeNode<T>>(root: T | null | undefined): ListPerson<T>[] {
  const out: ListPerson<T>[] = [];
  const seen = new Set<string>();
  const walk = (node: T, manager: T | null) => {
    // Guard against a cycle or a person listed twice.
    if (seen.has(node.person_id)) return;
    seen.add(node.person_id);
    const placeholder = isPlaceholderRoot(node);
    if (!placeholder) {
      out.push({
        node,
        reports_to_id: manager ? manager.person_id : null,
        managerName: manager ? manager.name : null,
        managerEmail: manager ? manager.email : null,
      });
    }
    const nextManager = placeholder ? null : node;
    for (const child of node.direct_reports) walk(child, nextManager);
  };
  if (root) walk(root, null);
  return out;
}

/** The number of people in the tree, not counting the placeholder root. */
export function countPeople<T extends OrgTreeNode<T>>(root: T | null | undefined): number {
  return flattenPeople(root).length;
}

/** The small line under a person's name. */
export function reportsToLine(managerName: string | null): string {
  return managerName ? `Reports to ${managerName}` : NO_MANAGER_LABEL;
}

const byName = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: 'base' });

/**
 * Group people by the person they report to. Groups are sorted by manager
 * name, with "No manager set" last; people in each group are sorted by name.
 * Two managers who share a name keep separate groups, labelled with their email.
 */
export function groupByManager<T extends OrgTreeNode<T>>(people: ListPerson<T>[]): ReportingGroup<T>[] {
  const groups = new Map<string, ReportingGroup<T> & { managerName: string | null; managerEmail: string | null }>();
  for (const person of people) {
    const key = person.reports_to_id ?? NO_MANAGER_KEY;
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        reports_to_id: person.reports_to_id,
        managerName: person.managerName,
        managerEmail: person.managerEmail,
        label: reportsToLine(person.managerName),
        people: [],
      };
      groups.set(key, group);
    }
    group.people.push(person);
  }

  const all = Array.from(groups.values());

  // Disambiguate managers who share a display name.
  const nameCounts = new Map<string, number>();
  for (const g of all) {
    if (g.managerName) nameCounts.set(g.managerName, (nameCounts.get(g.managerName) ?? 0) + 1);
  }
  for (const g of all) {
    if (g.managerName && (nameCounts.get(g.managerName) ?? 0) > 1 && g.managerEmail) {
      g.label = `${reportsToLine(g.managerName)} (${g.managerEmail})`;
    }
  }

  for (const g of all) g.people.sort((a, b) => byName(a.node.name, b.node.name));

  all.sort((a, b) => {
    if (a.key === NO_MANAGER_KEY) return b.key === NO_MANAGER_KEY ? 0 : 1;
    if (b.key === NO_MANAGER_KEY) return -1;
    return byName(a.label, b.label);
  });

  return all.map(({ key, reports_to_id, label, people: members }) => ({ key, reports_to_id, label, people: members }));
}

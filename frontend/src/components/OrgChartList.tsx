import React, { useMemo, useState } from 'react';
import { ChevronRight, ChevronDown, User } from 'lucide-react';
import { flattenPeople, groupByManager, reportsToLine } from '../lib/orgChartList';
import type { ListPerson } from '../lib/orgChartList';
import './OrgChartList.css';

interface OrgNode {
  person_id: string;
  name: string;
  email: string;
  job_title_name: string;
  department: string;
  photo_url?: string;
  reports_to_id?: string | null;
  level: number;
  direct_reports: OrgNode[];
  total_reports: number;
}

interface OrgChartListProps {
  data: OrgNode;
  expandedNodes: Set<string>;
  selectedNode: string | null;
  searchTerm: string;
  onNodeClick: (nodeId: string) => void;
  onNodeToggle: (nodeId: string) => void;
}

const matchesTerm = (node: OrgNode, term: string): boolean => {
  const t = term.toLowerCase();
  return (
    node.name.toLowerCase().includes(t) ||
    node.email.toLowerCase().includes(t) ||
    (!!node.job_title_name && node.job_title_name.toLowerCase().includes(t)) ||
    (!!node.department && node.department.toLowerCase().includes(t))
  );
};

const OrgChartList: React.FC<OrgChartListProps> = ({
  data,
  selectedNode,
  searchTerm,
  onNodeClick
}) => {
  const [collapsedSections, setCollapsedSections] = useState<Set<string>>(new Set());
  const [departmentFilter, setDepartmentFilter] = useState<string>('');

  // Everyone in the tree with the person they report to. The API's
  // placeholder root ("Organization") is not a person and is left out.
  const people = useMemo(() => flattenPeople(data), [data]);

  const departments = useMemo(
    () => Array.from(new Set(people.map(p => p.node.department).filter(Boolean))).sort(),
    [people]
  );

  const filteredPeople = people.filter(({ node }) =>
    (!searchTerm || matchesTerm(node, searchTerm)) &&
    (!departmentFilter || node.department === departmentFilter)
  );

  const groups = groupByManager(filteredPeople);

  const toggleSection = (key: string) => {
    setCollapsedSections(prev => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  };

  const renderUserRow = ({ node, managerName }: ListPerson<OrgNode>) => {
    const isSelected = selectedNode === node.person_id;
    const isMatch = !!searchTerm && matchesTerm(node, searchTerm);
    const reportCount = node.direct_reports.length;

    return (
      <div
        key={node.person_id}
        className={`org-list-row ${isSelected ? 'selected' : ''} ${isMatch ? 'highlighted' : ''}`}
        onClick={() => onNodeClick(node.person_id)}
      >
        <div className="row-avatar">
          {node.photo_url ? (
            <img src={node.photo_url} alt={node.name} />
          ) : (
            <div className="avatar-placeholder">
              <User size={16} />
            </div>
          )}
        </div>

        <div className="row-main">
          <div className="row-name">{node.name}</div>
          <div className="row-title">{node.job_title_name || 'No title'}</div>
          <div className={`row-manager ${managerName ? '' : 'none'}`}>{reportsToLine(managerName)}</div>
        </div>

        <div className="row-email">{node.email}</div>

        {node.department && (
          <div className="row-department">{node.department}</div>
        )}

        {reportCount > 0 && (
          <div className="row-reports">
            {reportCount} direct report{reportCount !== 1 ? 's' : ''}
          </div>
        )}
      </div>
    );
  };

  const isFiltered = !!searchTerm || !!departmentFilter;

  return (
    <div className="org-chart-list">
      <div className="list-header">
        <select
          className="department-filter"
          value={departmentFilter}
          onChange={(e) => setDepartmentFilter(e.target.value)}
        >
          <option value="">All Departments</option>
          {departments.map(dept => (
            <option key={dept} value={dept}>{dept}</option>
          ))}
        </select>
        <div className="results-count">
          {isFiltered
            ? `${filteredPeople.length} of ${people.length} ${people.length === 1 ? 'employee' : 'employees'}`
            : `${people.length} ${people.length === 1 ? 'employee' : 'employees'}`}
        </div>
      </div>

      <div className="list-content">
        {groups.map(group => {
          const isCollapsed = collapsedSections.has(group.key);

          return (
            <div key={group.key} className="level-group">
              <div
                className="level-header"
                onClick={() => toggleSection(group.key)}
              >
                <button className="collapse-btn" aria-label={isCollapsed ? 'Expand group' : 'Collapse group'}>
                  {isCollapsed ? <ChevronRight size={16} /> : <ChevronDown size={16} />}
                </button>
                <span className="level-title">{group.label}</span>
                <span className="level-count">{group.people.length}</span>
              </div>

              {!isCollapsed && (
                <div className="level-rows">
                  {group.people.map(person => renderUserRow(person))}
                </div>
              )}
            </div>
          );
        })}

        {filteredPeople.length === 0 && (
          <div className="no-results">
            <User size={32} />
            <p>No employees match your filters</p>
          </div>
        )}
      </div>
    </div>
  );
};

export default OrgChartList;

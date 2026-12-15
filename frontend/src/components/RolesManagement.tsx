import { useState, useEffect } from 'react';
import { Users, Loader2 } from 'lucide-react';
import { authFetch } from '../config/api';
import { BUILT_IN_ROLES } from '../lib/userRoles';
import './RolesManagement.css';

// Use versioned API paths
const API_BASE = '/api/v1';

interface UserStats {
  total: number;
  /** People holding each built-in role (lib/userRoles.ts BUILT_IN_ROLES). */
  byRole: Record<string, number>;
}

/**
 * The roles Helios has, and how many people hold each. A role is changed on
 * the person (Users, then the person's Role). Custom roles are not offered.
 */
export function RolesManagement() {
  const [userStats, setUserStats] = useState<UserStats | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const fetchUserStats = async () => {
      try {
        setLoading(true);
        const response = await authFetch(`${API_BASE}/organization/users/stats`);
        const data = await response.json();
        if (data.success) {
          setUserStats(data.data);
        } else {
          setFailed(true);
        }
      } catch (error) {
        console.error('Failed to fetch user stats:', error);
        setFailed(true);
      } finally {
        setLoading(false);
      }
    };
    fetchUserStats();
  }, []);

  return (
    <div className="roles-management">
      <div className="section-header">
        <div>
          <h2>Roles</h2>
          <p>Helios has five built-in roles. A person's role is changed on the person. Custom roles are not available.</p>
        </div>
      </div>

      {loading ? (
        <div className="loading-state">
          <Loader2 size={24} className="spin" />
          <span>Loading roles...</span>
        </div>
      ) : (
        <div className="roles-grid">
          {BUILT_IN_ROLES.map((role) => {
            const count = userStats?.byRole?.[role.value];
            return (
              <div key={role.value} className="role-card">
                <div className="role-header">
                  <div>
                    <h3>{role.label}</h3>
                    <span className="system-badge">Built in</span>
                  </div>
                </div>
                <p className="role-description">{role.description}</p>

                <div className="role-footer">
                  <span className="user-count">
                    <Users size={14} className="count-icon" />
                    {failed || count === undefined
                      ? 'Count not available'
                      : `${count} ${count === 1 ? 'person' : 'people'}`}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

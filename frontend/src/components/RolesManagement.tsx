import { useState, useEffect } from 'react';
import { Users, Loader2 } from 'lucide-react';
import { authFetch } from '../config/api';
import './RolesManagement.css';

// Use versioned API paths
const API_BASE = '/api/v1';

interface UserStats {
  total: number;
  byRole: {
    admin: number;
    manager: number;
    user: number;
  };
  managers: number;
}

/**
 * The roles Helios has, and how many people hold each.
 *
 * Helios has three built-in roles and no custom ones. This section used to
 * look like a role editor: permission tags that nothing enforces, a Create
 * Role dialog that saved nothing, and an Assign Users button connected to
 * nothing. It now shows what is true and says where a role is changed.
 */
const ROLES: { key: keyof UserStats['byRole']; name: string; description: string }[] = [
  {
    key: 'admin',
    name: 'Administrator',
    description: 'Full access to the Admin Console. Granted and removed under Administrators, above.',
  },
  {
    key: 'manager',
    name: 'Manager',
    description: 'A member of staff with a few extra rights over other people\'s records. Chosen when a person is added.',
  },
  {
    key: 'user',
    name: 'User',
    description: 'A member of staff. Signs in to their own profile and the staff pages.',
  },
];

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
          <p>Helios has three built-in roles. Custom roles are not available.</p>
        </div>
      </div>

      {loading ? (
        <div className="loading-state">
          <Loader2 size={24} className="spin" />
          <span>Loading roles...</span>
        </div>
      ) : (
        <div className="roles-grid">
          {ROLES.map((role) => {
            const count = userStats?.byRole?.[role.key];
            return (
              <div key={role.key} className="role-card">
                <div className="role-header">
                  <div>
                    <h3>{role.name}</h3>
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

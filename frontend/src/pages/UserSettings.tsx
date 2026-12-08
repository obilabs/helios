import { useState, useEffect } from 'react';
import {
  Settings,
  Bell,
  Globe,
  Palette,
  ChevronRight,
  Loader2,
  Check,
  Moon,
  Sun,
  Monitor,
} from 'lucide-react';
import './UserSettings.css';

interface UserSettingsProps {
  organizationId: string;
}

type ThemePreference = 'light' | 'dark' | 'system';

interface LifecycleNotifications {
  taskAssigned: boolean;
  taskReminder: boolean;
  taskOverdue: boolean;
  requestApproved: boolean;
  requestRejected: boolean;
  dailyDigest: boolean;
}

interface UserPreferences {
  theme: ThemePreference;
  emailNotifications: boolean;
  desktopNotifications: boolean;
  digestEmail: 'none' | 'daily' | 'weekly';
  timezone: string;
  language: string;
  lifecycleNotifications: LifecycleNotifications;
}

const TIMEZONES = [
  { value: 'America/New_York', label: 'Eastern Time (ET)' },
  { value: 'America/Chicago', label: 'Central Time (CT)' },
  { value: 'America/Denver', label: 'Mountain Time (MT)' },
  { value: 'America/Los_Angeles', label: 'Pacific Time (PT)' },
  { value: 'America/Phoenix', label: 'Arizona (MST)' },
  { value: 'America/Anchorage', label: 'Alaska Time (AKT)' },
  { value: 'Pacific/Honolulu', label: 'Hawaii Time (HT)' },
  { value: 'Europe/London', label: 'London (GMT/BST)' },
  { value: 'Europe/Paris', label: 'Paris (CET/CEST)' },
  { value: 'Europe/Berlin', label: 'Berlin (CET/CEST)' },
  { value: 'Asia/Tokyo', label: 'Tokyo (JST)' },
  { value: 'Asia/Shanghai', label: 'Shanghai (CST)' },
  { value: 'Asia/Kolkata', label: 'India (IST)' },
  { value: 'Australia/Sydney', label: 'Sydney (AEST)' },
  { value: 'UTC', label: 'UTC' },
];

const LANGUAGES = [
  { value: 'en', label: 'English' },
  { value: 'es', label: 'Spanish' },
  { value: 'fr', label: 'French' },
  { value: 'de', label: 'German' },
  { value: 'ja', label: 'Japanese' },
  { value: 'zh', label: 'Chinese' },
];

export function UserSettings({ organizationId: _organizationId }: UserSettingsProps) {
  const [activeSection, setActiveSection] = useState<'appearance' | 'notifications' | 'regional'>('appearance');
  const [preferences, setPreferences] = useState<UserPreferences>({
    theme: 'system',
    emailNotifications: true,
    desktopNotifications: false,
    digestEmail: 'weekly',
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    language: navigator.language.split('-')[0] || 'en',
    lifecycleNotifications: {
      taskAssigned: true,
      taskReminder: true,
      taskOverdue: true,
      requestApproved: true,
      requestRejected: true,
      dailyDigest: false,
    },
  });
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  // Apply theme to document
  const applyTheme = (theme: ThemePreference) => {
    let effectiveTheme: 'light' | 'dark' = 'light';

    if (theme === 'system') {
      // Check system preference
      effectiveTheme = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    } else {
      effectiveTheme = theme;
    }

    document.documentElement.setAttribute('data-theme', effectiveTheme);
  };

  // Load preferences from localStorage on mount
  useEffect(() => {
    const savedPrefs = localStorage.getItem('helios_user_preferences');
    if (savedPrefs) {
      try {
        const parsed = JSON.parse(savedPrefs);
        setPreferences((prev) => ({ ...prev, ...parsed }));
        // Apply saved theme
        if (parsed.theme) {
          applyTheme(parsed.theme);
        }
      } catch (e) {
        console.error('Failed to parse saved preferences');
      }
    }
  }, []);

  const handlePreferenceChange = <K extends keyof UserPreferences>(
    key: K,
    value: UserPreferences[K]
  ) => {
    setPreferences((prev) => {
      const updated = { ...prev, [key]: value };
      // Save to localStorage
      localStorage.setItem('helios_user_preferences', JSON.stringify(updated));

      // Apply theme immediately if theme changed
      if (key === 'theme') {
        applyTheme(value as ThemePreference);
      }

      return updated;
    });
    setSaved(false);
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      // In a real implementation, save to backend
      await new Promise((resolve) => setTimeout(resolve, 500));
      localStorage.setItem('helios_user_preferences', JSON.stringify(preferences));
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
    } catch (error) {
      console.error('Failed to save preferences:', error);
    }
    setSaving(false);
  };

  const getThemeIcon = (theme: ThemePreference) => {
    switch (theme) {
      case 'light':
        return <Sun size={16} />;
      case 'dark':
        return <Moon size={16} />;
      case 'system':
        return <Monitor size={16} />;
    }
  };

  const renderNavigation = () => (
    <nav className="settings-sidebar">
      <button
        className={`settings-nav-item ${activeSection === 'appearance' ? 'active' : ''}`}
        onClick={() => setActiveSection('appearance')}
      >
        <Palette size={16} />
        <span>Appearance</span>
        <ChevronRight size={14} className="nav-arrow" />
      </button>
      <button
        className={`settings-nav-item ${activeSection === 'notifications' ? 'active' : ''}`}
        onClick={() => setActiveSection('notifications')}
      >
        <Bell size={16} />
        <span>Notifications</span>
        <ChevronRight size={14} className="nav-arrow" />
      </button>
      <button
        className={`settings-nav-item ${activeSection === 'regional' ? 'active' : ''}`}
        onClick={() => setActiveSection('regional')}
      >
        <Globe size={16} />
        <span>Regional</span>
        <ChevronRight size={14} className="nav-arrow" />
      </button>
    </nav>
  );

  const renderAppearance = () => (
    <div className="settings-section">
      <h2>Appearance</h2>
      <p className="section-description">Customize how Helios looks for you</p>

      <div className="setting-group">
        <label className="setting-label">Theme</label>
        <div className="theme-options">
          {(['light', 'dark', 'system'] as ThemePreference[]).map((theme) => (
            <button
              key={theme}
              className={`theme-option ${preferences.theme === theme ? 'selected' : ''}`}
              onClick={() => handlePreferenceChange('theme', theme)}
            >
              {getThemeIcon(theme)}
              <span>{theme.charAt(0).toUpperCase() + theme.slice(1)}</span>
              {preferences.theme === theme && <Check size={14} className="check-icon" />}
            </button>
          ))}
        </div>
        <p className="setting-hint">
          {preferences.theme === 'system'
            ? 'Automatically matches your device settings'
            : preferences.theme === 'dark'
            ? 'Easy on the eyes in low light'
            : 'Classic light appearance'}
        </p>
      </div>
    </div>
  );

  const handleLifecycleNotificationChange = (key: keyof LifecycleNotifications, value: boolean) => {
    setPreferences((prev) => {
      const updated = {
        ...prev,
        lifecycleNotifications: {
          ...prev.lifecycleNotifications,
          [key]: value,
        },
      };
      localStorage.setItem('helios_user_preferences', JSON.stringify(updated));
      return updated;
    });
    setSaved(false);
  };

  const renderNotifications = () => (
    <div className="settings-section">
      <h2>Notifications</h2>
      <p className="section-description">Control how you receive updates</p>

      <div className="setting-group">
        <div className="toggle-setting">
          <div className="toggle-info">
            <label className="setting-label">Email Notifications</label>
            <p className="setting-hint">Receive important updates via email</p>
          </div>
          <label className="toggle-switch">
            <input
              type="checkbox"
              checked={preferences.emailNotifications}
              onChange={(e) => handlePreferenceChange('emailNotifications', e.target.checked)}
            />
            <span className="toggle-slider"></span>
          </label>
        </div>
      </div>

      <div className="setting-group">
        <div className="toggle-setting">
          <div className="toggle-info">
            <label className="setting-label">Desktop Notifications</label>
            <p className="setting-hint">Show browser notifications for updates</p>
          </div>
          <label className="toggle-switch">
            <input
              type="checkbox"
              checked={preferences.desktopNotifications}
              onChange={(e) => handlePreferenceChange('desktopNotifications', e.target.checked)}
            />
            <span className="toggle-slider"></span>
          </label>
        </div>
      </div>

      <div className="setting-group">
        <label className="setting-label">Email Digest</label>
        <select
          className="setting-select"
          value={preferences.digestEmail}
          onChange={(e) =>
            handlePreferenceChange('digestEmail', e.target.value as 'none' | 'daily' | 'weekly')
          }
        >
          <option value="none">No digest emails</option>
          <option value="daily">Daily summary</option>
          <option value="weekly">Weekly summary</option>
        </select>
        <p className="setting-hint">Receive a summary of activity</p>
      </div>

      {/* Lifecycle Task Notifications */}
      <div className="setting-group-header">
        <h3>Lifecycle Task Notifications</h3>
        <p className="section-description">Control notifications for onboarding and offboarding tasks</p>
      </div>

      <div className="setting-group">
        <div className="toggle-setting">
          <div className="toggle-info">
            <label className="setting-label">Task Assigned</label>
            <p className="setting-hint">Get notified when a new task is assigned to you</p>
          </div>
          <label className="toggle-switch">
            <input
              type="checkbox"
              checked={preferences.lifecycleNotifications.taskAssigned}
              onChange={(e) => handleLifecycleNotificationChange('taskAssigned', e.target.checked)}
            />
            <span className="toggle-slider"></span>
          </label>
        </div>
      </div>

      <div className="setting-group">
        <div className="toggle-setting">
          <div className="toggle-info">
            <label className="setting-label">Task Reminder</label>
            <p className="setting-hint">Receive reminders for tasks due soon</p>
          </div>
          <label className="toggle-switch">
            <input
              type="checkbox"
              checked={preferences.lifecycleNotifications.taskReminder}
              onChange={(e) => handleLifecycleNotificationChange('taskReminder', e.target.checked)}
            />
            <span className="toggle-slider"></span>
          </label>
        </div>
      </div>

      <div className="setting-group">
        <div className="toggle-setting">
          <div className="toggle-info">
            <label className="setting-label">Overdue Alerts</label>
            <p className="setting-hint">Get notified when your tasks become overdue</p>
          </div>
          <label className="toggle-switch">
            <input
              type="checkbox"
              checked={preferences.lifecycleNotifications.taskOverdue}
              onChange={(e) => handleLifecycleNotificationChange('taskOverdue', e.target.checked)}
            />
            <span className="toggle-slider"></span>
          </label>
        </div>
      </div>

      <div className="setting-group">
        <div className="toggle-setting">
          <div className="toggle-info">
            <label className="setting-label">Request Approved</label>
            <p className="setting-hint">Get notified when your lifecycle requests are approved</p>
          </div>
          <label className="toggle-switch">
            <input
              type="checkbox"
              checked={preferences.lifecycleNotifications.requestApproved}
              onChange={(e) => handleLifecycleNotificationChange('requestApproved', e.target.checked)}
            />
            <span className="toggle-slider"></span>
          </label>
        </div>
      </div>

      <div className="setting-group">
        <div className="toggle-setting">
          <div className="toggle-info">
            <label className="setting-label">Request Rejected</label>
            <p className="setting-hint">Get notified when your lifecycle requests are rejected</p>
          </div>
          <label className="toggle-switch">
            <input
              type="checkbox"
              checked={preferences.lifecycleNotifications.requestRejected}
              onChange={(e) => handleLifecycleNotificationChange('requestRejected', e.target.checked)}
            />
            <span className="toggle-slider"></span>
          </label>
        </div>
      </div>
    </div>
  );

  const renderRegional = () => (
    <div className="settings-section">
      <h2>Regional Settings</h2>
      <p className="section-description">Set your timezone and language preferences</p>

      <div className="setting-group">
        <label className="setting-label">Timezone</label>
        <select
          className="setting-select"
          value={preferences.timezone}
          onChange={(e) => handlePreferenceChange('timezone', e.target.value)}
        >
          {TIMEZONES.map((tz) => (
            <option key={tz.value} value={tz.value}>
              {tz.label}
            </option>
          ))}
        </select>
        <p className="setting-hint">Dates and times will be shown in this timezone</p>
      </div>

      <div className="setting-group">
        <label className="setting-label">Language</label>
        <select
          className="setting-select"
          value={preferences.language}
          onChange={(e) => handlePreferenceChange('language', e.target.value)}
        >
          {LANGUAGES.map((lang) => (
            <option key={lang.value} value={lang.value}>
              {lang.label}
            </option>
          ))}
        </select>
        <p className="setting-hint">Interface language (some content may remain in English)</p>
      </div>
    </div>
  );

  return (
    <div className="user-settings-page">
      <div className="page-header">
        <div className="header-icon">
          <Settings size={24} />
        </div>
        <div className="header-text">
          <h1>Settings</h1>
          <p className="page-subtitle">Manage your personal preferences. Your password and two-factor authentication are in My Account, in the menu under your initials.</p>
        </div>
      </div>

      <div className="settings-layout">
        {renderNavigation()}

        <div className="settings-content">
          {activeSection === 'appearance' && renderAppearance()}
          {activeSection === 'notifications' && renderNotifications()}
          {activeSection === 'regional' && renderRegional()}

          <div className="settings-footer">
            <button
              className="btn-primary"
              onClick={handleSave}
              disabled={saving}
            >
              {saving ? (
                <>
                  <Loader2 size={16} className="animate-spin" />
                  Saving...
                </>
              ) : saved ? (
                <>
                  <Check size={16} />
                  Saved
                </>
              ) : (
                'Save Changes'
              )}
            </button>
          </div>
        </div>
      </div>

    </div>
  );
}

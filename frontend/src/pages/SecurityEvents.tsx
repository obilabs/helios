import React, { useState, useEffect } from 'react';
import { AlertTriangle, ShieldAlert, Info, CheckCircle, Clock, User } from 'lucide-react';
import { securityEventsService } from '../services';
import type { SecurityEvent } from '../services';
import { messageOf } from '../config/api';
import './SecurityEvents.css';

const PAGE_SIZE = 100;

const SecurityEvents: React.FC = () => {
  const [events, setEvents] = useState<SecurityEvent[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  // null: not known (not read yet, or the read failed). Never shown as zero then.
  const [unacknowledged, setUnacknowledged] = useState<{ count: number; more: boolean } | null>(null);
  const [loading, setLoading] = useState(true);
  // A failed read of the list: the page says so instead of "No security events found".
  const [loadError, setLoadError] = useState<string | null>(null);
  // A failed action (acknowledge, load more): said above the list, which stays.
  const [error, setError] = useState<string | null>(null);
  const [severityFilter, setSeverityFilter] = useState<string>('all');
  const [acknowledgedFilter, setAcknowledgedFilter] = useState<string>('all');
  const [acknowledging, setAcknowledging] = useState<string | null>(null);

  useEffect(() => {
    loadEvents();
  }, [severityFilter, acknowledgedFilter]);

  const filters = () => {
    const params: { severity?: string; acknowledged?: boolean } = {};

    if (severityFilter !== 'all') {
      params.severity = severityFilter;
    }

    if (acknowledgedFilter === 'acknowledged') {
      params.acknowledged = true;
    } else if (acknowledgedFilter === 'unacknowledged') {
      params.acknowledged = false;
    }
    return params;
  };

  const loadCount = async () => {
    try {
      setUnacknowledged(await securityEventsService.countUnacknowledged());
    } catch {
      // The badge is left out rather than show a count nobody read.
      setUnacknowledged(null);
    }
  };

  const loadEvents = async () => {
    try {
      setLoading(true);
      setError(null);
      setLoadError(null);
      const page = await securityEventsService.getSecurityEvents({ ...filters(), limit: PAGE_SIZE });
      setEvents(page.data);
      setNextCursor(page.next_cursor);
    } catch (err) {
      setEvents([]);
      setNextCursor(null);
      setLoadError(messageOf(err, 'Failed to load security events'));
    } finally {
      setLoading(false);
    }
    loadCount();
  };

  const loadMore = async () => {
    if (!nextCursor) return;
    try {
      setLoadingMore(true);
      const page = await securityEventsService.getSecurityEvents({ ...filters(), limit: PAGE_SIZE, cursor: nextCursor });
      setEvents((prev) => [...prev, ...page.data]);
      setNextCursor(page.next_cursor);
    } catch (err) {
      setError(messageOf(err, 'Failed to load more security events'));
    } finally {
      setLoadingMore(false);
    }
  };

  const handleAcknowledge = async (eventId: string) => {
    try {
      setAcknowledging(eventId);
      await securityEventsService.acknowledgeEvent(eventId);
      await loadEvents();
    } catch (err) {
      setError(messageOf(err, 'Failed to acknowledge event'));
    } finally {
      setAcknowledging(null);
    }
  };

  const getSeverityIcon = (severity: string) => {
    switch (severity) {
      case 'critical':
        return <ShieldAlert className="severity-icon critical" />;
      case 'warning':
        return <AlertTriangle className="severity-icon warning" />;
      case 'info':
      default:
        return <Info className="severity-icon info" />;
    }
  };

  const getSeverityClass = (severity: string) => {
    return `severity-badge ${severity}`;
  };

  const formatDate = (dateString: string) => {
    const date = new Date(dateString);
    const now = new Date();
    const diffMs = now.getTime() - date.getTime();
    const diffMins = Math.floor(diffMs / 60000);
    const diffHours = Math.floor(diffMs / 3600000);
    const diffDays = Math.floor(diffMs / 86400000);

    if (diffMins < 1) return 'Just now';
    if (diffMins < 60) return `${diffMins} minutes ago`;
    if (diffHours < 24) return `${diffHours} hours ago`;
    if (diffDays < 7) return `${diffDays} days ago`;

    return date.toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      year: date.getFullYear() !== now.getFullYear() ? 'numeric' : undefined
    });
  };

  return (
    <div className="security-events-page">
      <div className="page-header">
        <div className="header-content">
          <div className="header-title-section">
            <h1>Security Events</h1>
            <p className="header-subtitle">Monitor and review security events in your organization</p>
          </div>
          {unacknowledged && unacknowledged.count > 0 && (
            <div className="unacknowledged-badge">
              <ShieldAlert size={16} />
              {unacknowledged.count}{unacknowledged.more ? '+' : ''} unacknowledged
            </div>
          )}
        </div>
      </div>

      <div className="filters-bar">
        <div className="filter-group">
          <label>Severity</label>
          <select
            value={severityFilter}
            onChange={(e) => setSeverityFilter(e.target.value)}
            className="filter-select"
          >
            <option value="all">All Severities</option>
            <option value="critical">Critical</option>
            <option value="warning">Warning</option>
            <option value="info">Info</option>
          </select>
        </div>

        <div className="filter-group">
          <label>Status</label>
          <select
            value={acknowledgedFilter}
            onChange={(e) => setAcknowledgedFilter(e.target.value)}
            className="filter-select"
          >
            <option value="all">All Events</option>
            <option value="unacknowledged">Unacknowledged</option>
            <option value="acknowledged">Acknowledged</option>
          </select>
        </div>

        <button onClick={loadEvents} className="refresh-button" disabled={loading}>
          Refresh
        </button>
      </div>

      {error && (
        <div className="error-banner" role="alert">
          <AlertTriangle size={16} />
          {error}
        </div>
      )}

      {loading ? (
        <div className="loading-state">
          <div className="loading-spinner" />
          <p>Loading security events...</p>
        </div>
      ) : loadError ? (
        <div className="error-banner" role="alert">
          <AlertTriangle size={16} />
          {loadError}
          <button onClick={loadEvents} className="refresh-button">Retry</button>
        </div>
      ) : events.length === 0 ? (
        <div className="empty-state">
          <ShieldAlert size={48} />
          <h3>No security events found</h3>
          <p>No security events match your current filters</p>
        </div>
      ) : (
        <div className="events-list">
          {events.map((event) => (
            <div
              key={event.id}
              className={`event-card ${event.acknowledged ? 'acknowledged' : 'unacknowledged'}`}
            >
              <div className="event-header">
                <div className="event-severity">
                  {getSeverityIcon(event.severity)}
                  <span className={getSeverityClass(event.severity)}>
                    {event.severity.toUpperCase()}
                  </span>
                </div>
                <div className="event-time">
                  <Clock size={14} />
                  {formatDate(event.created_at)}
                </div>
              </div>

              <div className="event-content">
                <h3 className="event-title">{event.title}</h3>
                <p className="event-description">{event.description}</p>

                {event.user_email && (
                  <div className="event-user">
                    <User size={14} />
                    {event.user_email}
                  </div>
                )}

                {event.details && (
                  <div className="event-details">
                    <details>
                      <summary>View details</summary>
                      <pre>{JSON.stringify(event.details, null, 2)}</pre>
                    </details>
                  </div>
                )}
              </div>

              <div className="event-footer">
                <div className="event-source">
                  {/* Events recorded before the source was stored have none. */}
                  Source: {event.source || 'not recorded'}
                </div>
                {event.acknowledged ? (
                  <div className="acknowledged-info">
                    <CheckCircle size={14} />
                    Acknowledged {event.acknowledged_at && formatDate(event.acknowledged_at)}
                  </div>
                ) : (
                  <button
                    onClick={() => handleAcknowledge(event.id)}
                    disabled={acknowledging === event.id}
                    className="acknowledge-button"
                  >
                    {acknowledging === event.id ? 'Acknowledging...' : 'Acknowledge'}
                  </button>
                )}
              </div>
            </div>
          ))}
          {nextCursor && (
            <button onClick={loadMore} className="refresh-button" disabled={loadingMore}>
              {loadingMore ? 'Loading...' : 'Load more'}
            </button>
          )}
        </div>
      )}
    </div>
  );
};

export default SecurityEvents;

import { User, Mic, Video, Sparkles, Tag, Star } from 'lucide-react';
import type { PersonCard as PersonCardType } from '../services/people.service';
import './PersonCard.css';

interface PersonCardProps {
  person: PersonCardType;
  onClick: (personId: string) => void;
  viewMode?: 'grid' | 'list';
}

export function PersonCard({ person, onClick, viewMode = 'grid' }: PersonCardProps) {
  const initials = `${person.first_name?.[0] || ''}${person.last_name?.[0] || ''}`.toUpperCase();

  if (viewMode === 'list') {
    return (
      <div className="person-card-list" onClick={() => onClick(person.id)}>
        {/* Avatar + name/title form a single "Name" cell so the row's four
            cells line up with the four column headers (Name/Department/
            Location/Info) instead of spilling onto a second line. */}
        <div className="person-name-cell">
          <div className="person-avatar-wrapper">
            {person.photo_url ? (
              <img src={person.photo_url} alt={person.full_name} className="person-avatar" />
            ) : (
              <div className="person-avatar-placeholder">
                {initials || <User size={20} />}
              </div>
            )}
            {person.is_new_joiner && (
              <span className="new-badge" title="New Joiner">
                <Sparkles size={10} />
              </span>
            )}
          </div>

          <div className="person-info">
            <div className="person-name">{person.full_name}</div>
            {person.job_title_name && <div className="person-title">{person.job_title_name}</div>}
          </div>
        </div>

        <div className="person-department">{person.department || '-'}</div>
        <div className="person-location">{person.location || '-'}</div>

        <div className="person-media-indicators">
          {person.has_voice_intro && (
            <span className="media-indicator" title="Has voice intro">
              <Mic size={14} />
            </span>
          )}
          {person.has_video_intro && (
            <span className="media-indicator" title="Has video intro">
              <Video size={14} />
            </span>
          )}
          {person.expertise_count > 0 && (
            <span className="media-indicator expertise" title={`${person.expertise_count} expertise topics`}>
              <Star size={14} />
              <span className="count">{person.expertise_count}</span>
            </span>
          )}
          {person.interest_count > 0 && (
            <span className="media-indicator interests" title={`${person.interest_count} interests`}>
              <Tag size={14} />
              <span className="count">{person.interest_count}</span>
            </span>
          )}
        </div>
      </div>
    );
  }

  // Grid view (default)
  return (
    <div className="person-card" onClick={() => onClick(person.id)}>
      <div className="person-card-header">
        <div className="person-avatar-large-wrapper">
          {person.photo_url ? (
            <img src={person.photo_url} alt={person.full_name} className="person-avatar-large" />
          ) : (
            <div className="person-avatar-large-placeholder">
              {initials || <User size={32} />}
            </div>
          )}
          {person.is_new_joiner && (
            <span className="new-badge-large" title="New Joiner">
              <Sparkles size={12} />
              New
            </span>
          )}
        </div>

        <div className="person-media-badges">
          {person.has_voice_intro && (
            <span className="media-badge voice" title="Voice intro available">
              <Mic size={14} />
            </span>
          )}
          {person.has_video_intro && (
            <span className="media-badge video" title="Video intro available">
              <Video size={14} />
            </span>
          )}
        </div>
      </div>

      <div className="person-card-body">
        <h3 className="person-name">{person.full_name}</h3>
        {person.job_title_name && <p className="person-title">{person.job_title_name}</p>}

        <div className="person-meta">
          {person.department && (
            <span className="meta-item department">{person.department}</span>
          )}
          {person.location && (
            <span className="meta-item location">{person.location}</span>
          )}
        </div>
      </div>

      <div className="person-card-footer">
        {person.expertise_count > 0 && (
          <span className="tag-count expertise" title="Ask me about">
            <Star size={12} />
            {person.expertise_count}
          </span>
        )}
        {person.interest_count > 0 && (
          <span className="tag-count interests" title="Interests">
            <Tag size={12} />
            {person.interest_count}
          </span>
        )}
      </div>
    </div>
  );
}

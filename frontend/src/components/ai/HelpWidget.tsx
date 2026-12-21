import { useState, useEffect, useRef } from 'react';
import { HelpCircle, X, ChevronRight, Loader2, BookOpen, Search, MessageSquare } from 'lucide-react';
import { api, messageOf } from '../../config/api';
import './HelpWidget.css';

interface HelpArticle {
  id: string;
  title: string;
  type: string;
  category: string;
  summary: string;
  content: string;
  keywords: string[];
}

interface HelpWidgetProps {
  currentPage: string;
  subContext?: string;
  externalOpen?: boolean;
  onExternalClose?: () => void;
  hideFloatingButton?: boolean;
  onAskAI?: (question: string) => void;
  /** Navigate the app to an in-app route from a [[nav:/path|label]] token in KB content. */
  onNavigate?: (path: string) => void;
}

export function HelpWidget({
  currentPage,
  subContext,
  externalOpen,
  onExternalClose,
  hideFloatingButton = false,
  onAskAI,
  onNavigate,
}: HelpWidgetProps) {
  const [internalOpen, setInternalOpen] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [articles, setArticles] = useState<HelpArticle[]>([]);
  const [selectedArticle, setSelectedArticle] = useState<HelpArticle | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<HelpArticle[]>([]);
  const [isSearching, setIsSearching] = useState(false);
  // A failed read of the page's articles or of a search: said, never "no articles".
  const [loadError, setLoadError] = useState<string | null>(null);
  const [searchError, setSearchError] = useState<string | null>(null);
  const widgetRef = useRef<HTMLDivElement>(null);
  const searchTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Use external control if provided, otherwise use internal state
  const isOpen = externalOpen !== undefined ? externalOpen : internalOpen;
  const setIsOpen = (open: boolean) => {
    if (externalOpen !== undefined) {
      if (!open && onExternalClose) {
        onExternalClose();
      }
    } else {
      setInternalOpen(open);
    }
  };

  // Fetch help content when page changes or widget opens
  useEffect(() => {
    if (isOpen) {
      fetchHelpContent();
    }
  }, [currentPage, subContext, isOpen]);

  // Fetch context-based help content
  const fetchHelpContent = async () => {
    setIsLoading(true);
    try {
      const contextKey = subContext ? `${currentPage}-${subContext}` : currentPage;
      const data = await api<{ articles: HelpArticle[] }>(`/api/v1/help/context/${encodeURIComponent(contextKey)}`);
      setArticles(data?.articles || []);
      setLoadError(null);
    } catch (error) {
      setArticles([]);
      setLoadError(messageOf(error, 'Help could not be loaded.'));
    } finally {
      setIsLoading(false);
    }
  };

  // Search help content
  const handleSearch = async (query: string) => {
    setSearchQuery(query);

    // Clear previous timeout
    if (searchTimeoutRef.current) {
      clearTimeout(searchTimeoutRef.current);
    }

    if (!query.trim()) {
      setSearchResults([]);
      setSearchError(null);
      return;
    }

    // Debounce search
    searchTimeoutRef.current = setTimeout(async () => {
      setIsSearching(true);
      try {
        const data = await api<{ articles: HelpArticle[] }>(`/api/v1/help/search?q=${encodeURIComponent(query)}&limit=5`);
        setSearchResults(data?.articles || []);
        setSearchError(null);
      } catch (error) {
        setSearchResults([]);
        setSearchError(messageOf(error, 'The search could not be run.'));
      } finally {
        setIsSearching(false);
      }
    }, 300);
  };

  // Close widget when clicking outside
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (widgetRef.current && !widgetRef.current.contains(event.target as Node)) {
        setIsOpen(false);
        setSelectedArticle(null);
        setSearchQuery('');
        setSearchResults([]);
      }
    };

    if (isOpen) {
      document.addEventListener('mousedown', handleClickOutside);
    }
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [isOpen, onExternalClose]);

  // Handle keyboard shortcuts
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (
        e.key === '?' &&
        !['INPUT', 'TEXTAREA', 'SELECT'].includes((e.target as HTMLElement).tagName)
      ) {
        e.preventDefault();
        setIsOpen(!isOpen);
      }
      if (e.key === 'Escape' && isOpen) {
        if (selectedArticle) {
          setSelectedArticle(null);
        } else {
          setIsOpen(false);
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, selectedArticle]);

  // Render inline tokens within a line: **bold** and [[nav:/path|label]] — the
  // latter becomes a clickable button that navigates the app (author-controlled
  // target; only same-app absolute paths are made clickable, never external URLs).
  const renderInline = (text: string) => {
    const TOKEN = /(\*\*.*?\*\*|\[\[nav:[^\]|]+\|[^\]]+\]\])/g;
    return text.split(TOKEN).map((part, i) => {
      if (part.startsWith('**') && part.endsWith('**')) {
        return <strong key={i}>{part.slice(2, -2)}</strong>;
      }
      const m = part.match(/^\[\[nav:([^\]|]+)\|([^\]]+)\]\]$/);
      if (m) {
        const path = m[1];
        const label = m[2];
        const safe = path.startsWith('/') && !path.startsWith('//') && !/^[a-z][\w+.-]*:/i.test(path);
        if (safe && onNavigate) {
          return (
            <button
              key={i}
              type="button"
              className="help-nav-link"
              onClick={() => { onNavigate(path); setIsOpen(false); }}
            >
              {label}
            </button>
          );
        }
        return label;
      }
      return part;
    });
  };

  // Format markdown-like content to JSX
  const formatContent = (content: string) => {
    const lines = content.split('\n');
    return lines.map((line, index) => {
      // Headers
      if (line.startsWith('**') && line.endsWith('**:')) {
        return <h4 key={index} className="help-content-header">{line.replace(/\*\*/g, '').replace(/:$/, '')}</h4>;
      }
      // List items (may contain inline bold + nav tokens)
      if (line.startsWith('- ')) {
        return <li key={index}>{renderInline(line.slice(2))}</li>;
      }
      // Empty lines
      if (!line.trim()) {
        return <br key={index} />;
      }
      // Regular paragraph (may contain inline bold + nav tokens)
      return <p key={index}>{renderInline(line)}</p>;
    });
  };

  const displayContext = subContext ? `${currentPage}-${subContext}` : currentPage;
  const displayArticles = searchQuery ? searchResults : articles;

  return (
    <div className="help-widget" ref={widgetRef}>
      {/* Floating button */}
      {!hideFloatingButton && (
        <button
          className={`help-widget-button ${isOpen ? 'active' : ''}`}
          onClick={() => {
            setIsOpen(!isOpen);
            setSelectedArticle(null);
            setSearchQuery('');
          }}
          title="Get help (press ?)"
          aria-label="Help"
        >
          {isOpen ? <X size={20} /> : <HelpCircle size={20} />}
        </button>
      )}

      {/* Help panel */}
      {isOpen && (
        <div className="help-widget-popup">
          <div className="help-widget-header">
            <div className="help-widget-title">
              <BookOpen size={16} />
              <span>Help</span>
            </div>
            <div className="help-header-actions">
              <span className="help-page-context">{formatPageName(displayContext)}</span>
              <button
                className="help-close-btn"
                onClick={() => setIsOpen(false)}
                title="Close"
              >
                <X size={16} />
              </button>
            </div>
          </div>

          {/* Search bar */}
          <div className="help-search">
            <Search size={14} className="help-search-icon" />
            <input
              type="text"
              placeholder="Search help..."
              value={searchQuery}
              onChange={(e) => handleSearch(e.target.value)}
              className="help-search-input"
            />
            {isSearching && <Loader2 size={14} className="spin help-search-loading" />}
          </div>

          {/* Content area */}
          <div className="help-content-area">
            {selectedArticle ? (
              // Article detail view
              <div className="help-article-detail">
                <button
                  className="help-back-btn"
                  onClick={() => setSelectedArticle(null)}
                >
                  <ChevronRight size={14} className="rotate-180" />
                  Back to list
                </button>
                <div className="help-article-content">
                  <h3>{selectedArticle.title}</h3>
                  <span className="help-article-type">{selectedArticle.type}</span>
                  <div className="help-article-body">
                    {formatContent(selectedArticle.content)}
                  </div>
                  {onAskAI && (
                    <button
                      className="help-ask-ai-btn"
                      onClick={() => {
                        const question = `Tell me more about "${selectedArticle.title}" - ${selectedArticle.summary}`;
                        onAskAI(question);
                        setIsOpen(false);
                      }}
                    >
                      <MessageSquare size={14} />
                      Ask AI about this
                    </button>
                  )}
                </div>
              </div>
            ) : isLoading ? (
              // Loading state
              <div className="help-loading">
                <Loader2 size={20} className="spin" />
                <span>Loading help...</span>
              </div>
            ) : (searchQuery ? searchError : loadError) ? (
              // A failed read: say so, not "no articles"
              <div className="help-empty" role="alert">
                <p>{searchQuery ? searchError : loadError}</p>
              </div>
            ) : displayArticles.length > 0 ? (
              // Article list
              <div className="help-article-list">
                <p className="help-list-label">
                  {searchQuery ? `Results for "${searchQuery}"` : 'Related help articles'}
                </p>
                <ul>
                  {displayArticles.map((article) => (
                    <li key={article.id}>
                      <button
                        className="help-article-btn"
                        onClick={() => setSelectedArticle(article)}
                      >
                        <div className="help-article-info">
                          <span className="help-article-title">{article.title}</span>
                          <span className="help-article-summary">{article.summary}</span>
                        </div>
                        <ChevronRight size={14} />
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            ) : (
              // Empty state
              <div className="help-empty">
                <BookOpen size={24} className="help-empty-icon" />
                <p>
                  {searchQuery
                    ? 'No articles found for your search.'
                    : 'No help articles available for this page.'}
                </p>
              </div>
            )}
          </div>

          {/* Footer */}
          <div className="help-widget-footer">
            <span className="keyboard-hint">
              Press <kbd>?</kbd> to toggle
            </span>
          </div>
        </div>
      )}
    </div>
  );
}

// Helper to format page name for display
function formatPageName(page: string): string {
  const names: Record<string, string> = {
    dashboard: 'Dashboard',
    users: 'Users',
    'users-active': 'Active Users',
    'users-staged': 'Staged Users',
    'users-suspended': 'Suspended Users',
    'users-deleted': 'Deleted Users',
    guests: 'Guests',
    contacts: 'Contacts',
    groups: 'Groups',
    settings: 'Settings',
    'settings-google-workspace': 'Google Workspace Setup',
    signatures: 'Signatures',
    'audit-logs': 'Audit Logs',
    'security-events': 'Security Events',
    'onboarding-templates': 'Onboarding Templates',
    'offboarding-templates': 'Offboarding Templates',
    'scheduled-actions': 'Scheduled Actions',
    requests: 'Requests',
    people: 'People Directory',
    orgChart: 'Org Chart',
    console: 'Developer Console',
    workspaces: 'Workspaces',
    'media-files': 'Media Files',
    'external-sharing': 'External Sharing',
    'email-security': 'Mail Search',
    administrators: 'Administrators',
    'my-profile': 'My Profile',
    'my-account': 'My Account',
    'my-team': 'My Team',
    'my-groups': 'My Groups',
  };
  return names[page] || page.charAt(0).toUpperCase() + page.slice(1).replace(/-/g, ' ');
}

export default HelpWidget;

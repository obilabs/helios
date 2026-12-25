import { useState, useEffect } from 'react';
import {
  Loader2,
  Save,
  TestTube,
  CheckCircle,
  XCircle,
  Eye,
  EyeOff,
  Bot,
  Zap,
  Server,
  Activity,
  BarChart3,
  ExternalLink,
  Wrench,
  MessageSquare,
  Users,
  UsersRound,
  FileText,
  Terminal,
  HelpCircle,
  Shield,
  UserCog,
  UserCheck,
  RefreshCw,
  AlertTriangle
} from 'lucide-react';
import { ToggleSwitch } from '@/components/ui';
import { api, apiAll, messageOf } from '../../config/api';

type AIRole = 'viewer' | 'operator' | 'admin';
import './AISettings.css';
import { errorText } from '../../lib/errorText';

interface MCPToolsConfig {
  help: boolean;
  users: boolean;
  groups: boolean;
  reports: boolean;
  commands: boolean;
}

interface AIConfig {
  is_configured: boolean;
  is_enabled: boolean;
  primary_endpoint_url: string;
  primary_model: string;
  has_primary_api_key: boolean;
  fallback_endpoint_url: string | null;
  fallback_model: string | null;
  has_fallback_api_key: boolean;
  tool_call_model: string | null;
  max_tokens_per_request: number;
  temperature: number;
  context_window_tokens: number;
  requests_per_minute_limit: number;
  tokens_per_day_limit: number;
  // MCP configuration
  mcp_enabled: boolean;
  mcp_tools: MCPToolsConfig;
  // Custom prompt configuration
  use_custom_prompt: boolean;
  custom_system_prompt: string;
  // AI Role
  ai_role: AIRole;
}

interface TestResult {
  success: boolean;
  message: string;
  model_info?: {
    model: string;
    response_time: number;
  };
  error?: string;
}

interface UsageStats {
  total_requests: number;
  total_tokens: number;
  avg_latency_ms: number;
  error_rate: number;
  by_day: Array<{ date: string; requests: number; tokens: number }>;
  by_model: Array<{ model: string; requests: number; tokens: number }>;
}

interface OllamaModel {
  name: string;
  size: number;
  size_formatted: string;
  modified_at: string;
  digest: string;
  family?: string;
  parameter_size?: string;
  quantization?: string;
  estimated_tool_support: 'likely' | 'unlikely' | 'unknown';
}

interface ToolTestResult {
  supports_tools: boolean;
  test_result: 'success' | 'no_tool_call' | 'parse_error' | 'error' | 'inconclusive';
  details: string;
}

interface AISettingsProps {
  organizationId: string;
  onViewUsage?: () => void;
  onConfigSaved?: () => void;
}

const COMMON_ENDPOINTS = [
  { label: 'Custom URL', value: '' },
  { label: 'OpenAI', value: 'https://api.openai.com/v1' },
  { label: 'Azure OpenAI', value: '' },
  { label: 'Ollama', value: 'http://localhost:11434/v1' },
  { label: 'LiteLLM', value: 'http://localhost:4000/v1' },
  { label: 'vLLM', value: 'http://localhost:8000/v1' },
  { label: 'OpenRouter', value: 'https://openrouter.ai/api/v1' },
  { label: 'Groq', value: 'https://api.groq.com/openai/v1' },
  { label: 'Together AI', value: 'https://api.together.xyz/v1' },
  { label: 'Anthropic (via proxy)', value: '' },
];

const COMMON_MODELS = [
  'gpt-4o',
  'gpt-4o-mini',
  'gpt-4-turbo',
  'gpt-3.5-turbo',
  'claude-3-opus',
  'claude-3-sonnet',
  'claude-3-haiku',
  'llama3.1:70b',
  'llama3.1:8b',
  'mixtral:8x7b'
];

export function AISettings({ organizationId, onViewUsage, onConfigSaved }: AISettingsProps) {
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const [isTesting, setIsTesting] = useState<'primary' | 'fallback' | null>(null);
  const [testResult, setTestResult] = useState<{ type: 'primary' | 'fallback'; result: TestResult } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [showPrimaryKey, setShowPrimaryKey] = useState(false);
  const [showFallbackKey, setShowFallbackKey] = useState(false);
  const [usageStats, setUsageStats] = useState<UsageStats | null>(null);
  /** The saved configuration could not be read: the form is not shown, so it cannot overwrite it with blanks. */
  const [configError, setConfigError] = useState<string | null>(null);
  /** The usage figures could not be read: said, rather than shown as none. */
  const [usageError, setUsageError] = useState<string | null>(null);

  // Form state
  const [isEnabled, setIsEnabled] = useState(false);
  const [primaryEndpointUrl, setPrimaryEndpointUrl] = useState('https://api.openai.com/v1');
  const [primaryApiKey, setPrimaryApiKey] = useState('');
  const [primaryModel, setPrimaryModel] = useState('gpt-4o');
  const [hasPrimaryApiKey, setHasPrimaryApiKey] = useState(false);

  const [enableFallback, setEnableFallback] = useState(false);
  const [fallbackEndpointUrl, setFallbackEndpointUrl] = useState('');
  const [fallbackApiKey, setFallbackApiKey] = useState('');
  const [fallbackModel, setFallbackModel] = useState('');
  const [hasFallbackApiKey, setHasFallbackApiKey] = useState(false);

  const [toolCallModel, setToolCallModel] = useState('');
  const [enableToolCallModel, setEnableToolCallModel] = useState(false);

  const [maxTokensPerRequest, setMaxTokensPerRequest] = useState(4096);
  const [temperature, setTemperature] = useState(0.7);
  const [requestsPerMinuteLimit, setRequestsPerMinuteLimit] = useState(20);
  const [tokensPerDayLimit, setTokensPerDayLimit] = useState(100000);

  // MCP Server configuration
  const [enableMcp, setEnableMcp] = useState(false);
  const [mcpTools, setMcpTools] = useState({
    help: true,
    users: true,
    groups: true,
    reports: true,
    commands: true
  });

  // System prompt configuration
  const [customSystemPrompt, setCustomSystemPrompt] = useState('');
  const [useCustomPrompt, setUseCustomPrompt] = useState(false);
  const [defaultPrompt, setDefaultPrompt] = useState('');

  // The built-in prompt, so an administrator can read it, start from it, and go back to it.
  const loadDefaultPrompt = async (): Promise<string> => {
    if (defaultPrompt) return defaultPrompt;
    try {
      const { prompt } = await api<{ prompt: string }>('/api/v1/ai/default-prompt');
      setDefaultPrompt(prompt || '');
      return prompt || '';
    } catch (err) {
      setError(`The built-in prompt could not be loaded: ${messageOf(err, 'the server did not answer.')}`);
      return '';
    }
  };

  const toggleCustomPrompt = async (checked: boolean) => {
    setUseCustomPrompt(checked);
    if (checked && !customSystemPrompt.trim()) {
      setCustomSystemPrompt(await loadDefaultPrompt());
    }
  };

  const resetPromptToDefault = async () => {
    setCustomSystemPrompt(await loadDefaultPrompt());
  };

  // AI Role
  const [aiRole, setAiRole] = useState<AIRole>('viewer');

  // Model discovery state
  const [availableModels, setAvailableModels] = useState<OllamaModel[]>([]);
  const [loadingModels, setLoadingModels] = useState(false);
  const [modelsError, setModelsError] = useState<string | null>(null);

  // Tool support test state
  const [toolTestResult, setToolTestResult] = useState<ToolTestResult | null>(null);
  const [testingTools, setTestingTools] = useState(false);

  useEffect(() => {
    fetchConfig();
    fetchUsage();
  }, [organizationId]);

  const fetchConfig = async () => {
    try {
      setIsLoading(true);
      setConfigError(null);
      const config = await api<AIConfig & { is_configured?: boolean }>('/api/v1/ai/config');
      if (config?.is_configured) {
        setIsEnabled(config.is_enabled);
        setPrimaryEndpointUrl(config.primary_endpoint_url);
        setPrimaryModel(config.primary_model);
        setHasPrimaryApiKey(config.has_primary_api_key);

        if (config.fallback_endpoint_url) {
          setEnableFallback(true);
          setFallbackEndpointUrl(config.fallback_endpoint_url);
          setFallbackModel(config.fallback_model || '');
          setHasFallbackApiKey(config.has_fallback_api_key);
        }

        if (config.tool_call_model) {
          setEnableToolCallModel(true);
          setToolCallModel(config.tool_call_model);
        }

        setMaxTokensPerRequest(config.max_tokens_per_request);
        setTemperature(config.temperature);
        setRequestsPerMinuteLimit(config.requests_per_minute_limit);
        setTokensPerDayLimit(config.tokens_per_day_limit);

        // Load MCP configuration
        setEnableMcp(config.mcp_enabled ?? false);
        if (config.mcp_tools) {
          setMcpTools(config.mcp_tools);
        }

        // Load custom prompt configuration
        setUseCustomPrompt(config.use_custom_prompt ?? false);
        setCustomSystemPrompt(config.custom_system_prompt || '');

        // Load AI role
        setAiRole(config.ai_role || 'viewer');
      }
    } catch (err) {
      setConfigError(messageOf(err, 'The server did not answer.'));
    } finally {
      setIsLoading(false);
    }
  };

  const fetchUsage = async () => {
    try {
      setUsageStats(await api<UsageStats>('/api/v1/ai/usage?days=30'));
      setUsageError(null);
    } catch (err) {
      setUsageStats(null);
      setUsageError(messageOf(err, 'The server did not answer.'));
    }
  };

  const handleTestConnection = async (type: 'primary' | 'fallback') => {
    setIsTesting(type);
    setTestResult(null);

    try {
      const endpoint = type === 'primary' ? primaryEndpointUrl : fallbackEndpointUrl;
      const apiKey = type === 'primary' ? primaryApiKey : fallbackApiKey;
      const model = type === 'primary' ? primaryModel : fallbackModel;

      const result = await api<TestResult>('/api/v1/ai/test-connection', {
        method: 'POST',
        json: { endpoint, api_key: apiKey || undefined, model }
      });
      setTestResult({ type, result });
    } catch (err) {
      setTestResult({
        type,
        result: { success: false, message: 'Test failed', error: messageOf(err, 'The server did not answer.') }
      });
    } finally {
      setIsTesting(null);
    }
  };

  const handleSave = async () => {
    setIsSaving(true);
    setError(null);
    setSuccessMessage(null);

    try {
      const config: Record<string, any> = {
        is_enabled: isEnabled,
        primary_endpoint_url: primaryEndpointUrl,
        primary_model: primaryModel,
        max_tokens_per_request: maxTokensPerRequest,
        temperature,
        requests_per_minute_limit: requestsPerMinuteLimit,
        tokens_per_day_limit: tokensPerDayLimit,
        // MCP configuration
        mcp_enabled: enableMcp,
        mcp_tools: enableMcp ? mcpTools : { help: true, users: true, groups: true, reports: true, commands: true },
        // Custom prompt configuration
        use_custom_prompt: useCustomPrompt,
        custom_system_prompt: useCustomPrompt ? customSystemPrompt : null,
        // AI Role
        ai_role: aiRole
      };

      // Only include API key if it's been changed
      if (primaryApiKey) {
        config.primary_api_key = primaryApiKey;
      }

      if (enableFallback && fallbackEndpointUrl && fallbackModel) {
        config.fallback_endpoint_url = fallbackEndpointUrl;
        config.fallback_model = fallbackModel;
        if (fallbackApiKey) {
          config.fallback_api_key = fallbackApiKey;
        }
      } else {
        config.fallback_endpoint_url = null;
        config.fallback_model = null;
        config.fallback_api_key = null;
      }

      if (enableToolCallModel && toolCallModel) {
        config.tool_call_model = toolCallModel;
      } else {
        config.tool_call_model = null;
      }

      await api('/api/v1/ai/config', { method: 'PUT', json: config });
      setSuccessMessage('AI configuration saved successfully');
      // Clear API key fields after save (they're now stored)
      setPrimaryApiKey('');
      setFallbackApiKey('');
      setHasPrimaryApiKey(true);
      if (enableFallback) {
        setHasFallbackApiKey(true);
      }
      // Notify parent that config was saved (to refresh AI status)
      onConfigSaved?.();
      setTimeout(() => setSuccessMessage(null), 3000);
    } catch (err) {
      setError(messageOf(err, 'Failed to save configuration'));
    } finally {
      setIsSaving(false);
    }
  };

  const discoverModels = async () => {
    if (!primaryEndpointUrl) {
      setModelsError('Please enter an endpoint URL first');
      return;
    }

    setLoadingModels(true);
    setModelsError(null);
    try {
      // Pass the endpoint URL from the form, not the saved config
      const models = await apiAll<OllamaModel>(`/api/v1/ai/models?endpoint=${encodeURIComponent(primaryEndpointUrl)}&limit=500`);
      setAvailableModels(models);
      if (models.length === 0) {
        setModelsError('No models found. Make sure Ollama is running and has models installed.');
      }
    } catch (err) {
      setModelsError(messageOf(err, 'Failed to connect to Ollama'));
    } finally {
      setLoadingModels(false);
    }
  };

  const testToolSupport = async () => {
    if (!primaryEndpointUrl || !primaryModel) return;

    setTestingTools(true);
    setToolTestResult(null);
    try {
      setToolTestResult(await api<ToolTestResult>('/api/v1/ai/test-tools', {
        method: 'POST',
        json: {
          endpoint: primaryEndpointUrl,
          api_key: primaryApiKey || undefined,
          model: primaryModel
        }
      }));
    } catch (err) {
      setToolTestResult({
        supports_tools: false,
        test_result: 'error',
        details: messageOf(err, 'Test failed')
      });
    } finally {
      setTestingTools(false);
    }
  };

  const getToolSupportBadge = (support: 'likely' | 'unlikely' | 'unknown') => {
    switch (support) {
      case 'likely':
        return <span className="tool-badge likely">Tools: Likely</span>;
      case 'unlikely':
        return <span className="tool-badge unlikely">Tools: Unlikely</span>;
      default:
        return <span className="tool-badge unknown">Tools: Unknown</span>;
    }
  };

  if (isLoading) {
    return (
      <div className="ai-settings-loading">
        <Loader2 className="spin" size={24} />
        <span>Loading AI configuration...</span>
      </div>
    );
  }

  if (configError) {
    return (
      <div className="ai-settings">
        <div className="ai-settings-error" role="alert">
          <XCircle size={16} />
          <span>The AI configuration could not be loaded: {configError}</span>
          <button type="button" className="view-usage-btn" onClick={fetchConfig}>Retry</button>
        </div>
      </div>
    );
  }

  return (
    <div className="ai-settings">
      <div className="ai-settings-section ai-settings-enable-section">
        <div className="enable-row">
          <div className="enable-info">
            <Bot size={20} className="enable-icon" />
            <div>
              <strong>Enable AI Assistant</strong>
              <p>Allow users to interact with an AI assistant powered by your choice of LLM provider</p>
            </div>
          </div>
          <ToggleSwitch
            checked={isEnabled}
            onChange={setIsEnabled}
          />
        </div>
      </div>

      {error && (
        <div className="ai-settings-error">
          <XCircle size={16} />
          <span>{error}</span>
        </div>
      )}

      {successMessage && (
        <div className="ai-settings-success">
          <CheckCircle size={16} />
          <span>{successMessage}</span>
        </div>
      )}

      <div className="ai-settings-section">
        <div className="section-title">
          <Server size={16} />
          <span>Primary Model</span>
          <span className="required-badge">Required</span>
        </div>

        <div className="form-group">
          <label>Endpoint URL</label>
          <input
            type="text"
            value={primaryEndpointUrl}
            onChange={(e) => setPrimaryEndpointUrl(e.target.value)}
            placeholder="http://your-server:11434/v1"
          />
          <span className="form-hint">
            Any OpenAI-compatible endpoint. Examples: http://ollama-server:11434/v1, http://10.10.10.200:11434/v1, http://litellm:4000/v1
          </span>
          <div className="endpoint-presets">
            <span className="presets-label">Quick fill:</span>
            {COMMON_ENDPOINTS.filter(ep => ep.value).map(ep => (
              <button
                key={ep.label}
                type="button"
                className={`preset-btn ${primaryEndpointUrl === ep.value ? 'active' : ''}`}
                onClick={() => setPrimaryEndpointUrl(ep.value)}
              >
                {ep.label}
              </button>
            ))}
          </div>
        </div>

        <div className="form-group">
          <label>API Key {!hasPrimaryApiKey && <span className="optional">(optional for local models)</span>}</label>
          <div className="input-with-toggle">
            <input
              type={showPrimaryKey ? 'text' : 'password'}
              value={primaryApiKey}
              onChange={(e) => setPrimaryApiKey(e.target.value)}
              placeholder={hasPrimaryApiKey ? '••••••••••••••••••••' : 'sk-...'}
            />
            <button
              type="button"
              className="toggle-visibility"
              onClick={() => setShowPrimaryKey(!showPrimaryKey)}
            >
              {showPrimaryKey ? <EyeOff size={16} /> : <Eye size={16} />}
            </button>
          </div>
          {hasPrimaryApiKey && !primaryApiKey && (
            <span className="form-hint success">API key is configured. Enter a new key to replace it.</span>
          )}
        </div>

        <div className="form-group">
          <label>Model Name</label>
          <div className="model-selector-row">
            {/* When models are discovered, show dropdown. Otherwise show text input */}
            {availableModels.length > 0 ? (
              <select
                className="form-input model-select"
                value={primaryModel}
                onChange={(e) => {
                  setPrimaryModel(e.target.value);
                  setToolTestResult(null);
                }}
              >
                <option value="">Select a model...</option>
                {availableModels.map(m => (
                  <option key={m.name} value={m.name}>
                    {m.name} ({m.size_formatted}) {m.estimated_tool_support === 'likely' ? '✓ Tools' : m.estimated_tool_support === 'unlikely' ? '✗ No Tools' : ''}
                  </option>
                ))}
              </select>
            ) : (
              <input
                type="text"
                value={primaryModel}
                onChange={(e) => {
                  setPrimaryModel(e.target.value);
                  setToolTestResult(null);
                }}
                placeholder="gpt-4o, llama3.1:8b, etc."
                className="model-input"
                list="primary-models"
              />
            )}
            <datalist id="primary-models">
              {COMMON_MODELS.map(m => <option key={m} value={m} />)}
            </datalist>
            <button
              type="button"
              onClick={discoverModels}
              disabled={loadingModels || !primaryEndpointUrl}
              className="btn-secondary discover-btn"
              title="Discover available models from Ollama/vLLM"
            >
              {loadingModels ? (
                <Loader2 className="spin" size={16} />
              ) : (
                <RefreshCw size={16} />
              )}
              {availableModels.length > 0 ? 'Refresh' : 'Discover'}
            </button>
          </div>
          {availableModels.length > 0 ? (
            <span className="form-hint success">
              <CheckCircle size={12} /> {availableModels.length} models discovered from server
            </span>
          ) : (
            <span className="form-hint">
              Model identifier (e.g., gpt-4o, llama3.1:70b). Click Discover for Ollama/vLLM servers.
            </span>
          )}

          {/* Show selected model info when using discovered models */}
          {primaryModel && availableModels.find(m => m.name === primaryModel) && (
            <div className="selected-model-info">
              {(() => {
                const selected = availableModels.find(m => m.name === primaryModel);
                if (!selected) return null;
                return (
                  <>
                    <span className="model-detail"><strong>Size:</strong> {selected.size_formatted}</span>
                    <span className="model-detail">{getToolSupportBadge(selected.estimated_tool_support)}</span>
                  </>
                );
              })()}
            </div>
          )}

          {modelsError && (
            <div className="models-error">
              <AlertTriangle size={14} />
              <span>{modelsError}</span>
            </div>
          )}
        </div>

        <div className="form-actions-row">
          <button
            className="btn-secondary"
            onClick={() => handleTestConnection('primary')}
            disabled={!primaryEndpointUrl || !primaryModel || isTesting === 'primary'}
          >
            {isTesting === 'primary' ? (
              <><Loader2 className="spin" size={16} /> Testing...</>
            ) : (
              <><TestTube size={16} /> Test Connection</>
            )}
          </button>

          <button
            className="btn-secondary"
            onClick={testToolSupport}
            disabled={!primaryEndpointUrl || !primaryModel || testingTools}
            title="Test if this model supports function/tool calling"
          >
            {testingTools ? (
              <><Loader2 className="spin" size={16} /> Testing...</>
            ) : (
              <><Wrench size={16} /> Test Tool Support</>
            )}
          </button>

          {testResult?.type === 'primary' && (
            <div className={`test-result ${testResult.result.success ? 'success' : 'error'}`}>
              {testResult.result.success ? (
                <>
                  <CheckCircle size={16} />
                  <span>Connected to {testResult.result.model_info?.model} ({testResult.result.model_info?.response_time}ms)</span>
                </>
              ) : (
                <>
                  <XCircle size={16} />
                  <span>{errorText(testResult.result.error, 'Connection failed')}</span>
                </>
              )}
            </div>
          )}
        </div>

        {/* Tool test result */}
        {toolTestResult && (
          <div className={`tool-test-result ${toolTestResult.supports_tools ? 'success' : 'warning'}`}>
            {toolTestResult.supports_tools ? (
              <>
                <CheckCircle size={16} />
                <span>Model supports tool/function calling</span>
              </>
            ) : (
              <>
                <AlertTriangle size={16} />
                <div className="tool-test-details">
                  <span>{toolTestResult.details}</span>
                  {toolTestResult.test_result === 'no_tool_call' && (
                    <span className="tool-test-hint">Try using qwen2.5-coder:latest or llama3.1 for tool support.</span>
                  )}
                </div>
              </>
            )}
          </div>
        )}
      </div>

      <div className="ai-settings-section">
        <div className="section-title">
          <Zap size={16} />
          <span>Fallback Model</span>
          <span className="optional-badge">Optional</span>
        </div>

        <label className="checkbox-label">
          <input
            type="checkbox"
            checked={enableFallback}
            onChange={(e) => setEnableFallback(e.target.checked)}
          />
          <span>Enable fallback model (used when primary fails)</span>
        </label>

        {enableFallback && (
          <>
            <div className="form-group">
              <label>Endpoint URL</label>
              <input
                type="text"
                value={fallbackEndpointUrl}
                onChange={(e) => setFallbackEndpointUrl(e.target.value)}
                placeholder="http://localhost:11434/v1"
              />
            </div>

            <div className="form-group">
              <label>API Key <span className="optional">(optional)</span></label>
              <div className="input-with-toggle">
                <input
                  type={showFallbackKey ? 'text' : 'password'}
                  value={fallbackApiKey}
                  onChange={(e) => setFallbackApiKey(e.target.value)}
                  placeholder={hasFallbackApiKey ? '••••••••••••••••••••' : 'Leave empty for local models'}
                />
                <button
                  type="button"
                  className="toggle-visibility"
                  onClick={() => setShowFallbackKey(!showFallbackKey)}
                >
                  {showFallbackKey ? <EyeOff size={16} /> : <Eye size={16} />}
                </button>
              </div>
            </div>

            <div className="form-group">
              <label>Model Name</label>
              <input
                type="text"
                value={fallbackModel}
                onChange={(e) => setFallbackModel(e.target.value)}
                placeholder="llama3.1:70b"
                list="fallback-models"
              />
              <datalist id="fallback-models">
                {COMMON_MODELS.map(m => <option key={m} value={m} />)}
              </datalist>
            </div>

            <div className="form-actions-row">
              <button
                className="btn-secondary"
                onClick={() => handleTestConnection('fallback')}
                disabled={!fallbackEndpointUrl || !fallbackModel || isTesting === 'fallback'}
              >
                {isTesting === 'fallback' ? (
                  <><Loader2 className="spin" size={16} /> Testing...</>
                ) : (
                  <><TestTube size={16} /> Test Connection</>
                )}
              </button>

              {testResult?.type === 'fallback' && (
                <div className={`test-result ${testResult.result.success ? 'success' : 'error'}`}>
                  {testResult.result.success ? (
                    <>
                      <CheckCircle size={16} />
                      <span>Connected ({testResult.result.model_info?.response_time}ms)</span>
                    </>
                  ) : (
                    <>
                      <XCircle size={16} />
                      <span>{errorText(testResult.result.error, 'Connection failed')}</span>
                    </>
                  )}
                </div>
              )}
            </div>
          </>
        )}
      </div>

      {/* Tool Call Model Section */}
      <div className="ai-settings-section">
        <div className="section-title">
          <Zap size={16} />
          <span>Tool Call Model</span>
          <span className="optional-badge">Optional</span>
        </div>
        <p className="section-description">
          Use a different model for requests that include tool/function calls.
          This allows you to use a smaller, faster model for simple queries and a more capable model for tool calls.
        </p>

        <div className="checkbox-group">
          <label className="checkbox-label">
            <input
              type="checkbox"
              checked={enableToolCallModel}
              onChange={(e) => setEnableToolCallModel(e.target.checked)}
            />
            <span className="checkbox-text">Use separate model for tool calls</span>
          </label>
        </div>

        {enableToolCallModel && (
          <div className="form-group">
            <label>Tool Call Model</label>
            <input
              type="text"
              value={toolCallModel}
              onChange={(e) => setToolCallModel(e.target.value)}
              placeholder="gpt-4o (leave empty to use primary model)"
              list="tool-models"
            />
            <datalist id="tool-models">
              {COMMON_MODELS.map(m => <option key={m} value={m} />)}
            </datalist>
            <p className="form-hint">
              When tool calls are detected, this model will be used instead of the primary model.
              Recommended: Use a model with strong function calling support like gpt-4o.
            </p>
          </div>
        )}
      </div>

      {/* MCP Server Configuration */}
      <div className="ai-settings-section">
        <div className="section-title">
          <Wrench size={16} />
          <span>MCP Server & Tools</span>
          <span className="optional-badge">Optional</span>
        </div>
        <p className="section-description">
          Enable the Model Context Protocol (MCP) server to give AI assistants access to Helios data through structured tools.
        </p>

        <div className="checkbox-group">
          <label className="checkbox-label">
            <input
              type="checkbox"
              checked={enableMcp}
              onChange={(e) => setEnableMcp(e.target.checked)}
            />
            <span className="checkbox-text">Enable MCP Server</span>
          </label>
        </div>

        {enableMcp && (
          <div className="mcp-tools-section">
            <label className="tools-label">Available Tools:</label>
            <div className="tools-grid">
              <label className="tool-checkbox">
                <input
                  type="checkbox"
                  checked={mcpTools.help}
                  onChange={(e) => setMcpTools({ ...mcpTools, help: e.target.checked })}
                />
                <HelpCircle size={16} />
                <span>Help Search</span>
                <small>Search documentation and guides</small>
              </label>
              <label className="tool-checkbox">
                <input
                  type="checkbox"
                  checked={mcpTools.users}
                  onChange={(e) => setMcpTools({ ...mcpTools, users: e.target.checked })}
                />
                <Users size={16} />
                <span>User Tools</span>
                <small>List, get, and query users</small>
              </label>
              <label className="tool-checkbox">
                <input
                  type="checkbox"
                  checked={mcpTools.groups}
                  onChange={(e) => setMcpTools({ ...mcpTools, groups: e.target.checked })}
                />
                <UsersRound size={16} />
                <span>Group Tools</span>
                <small>List, get, and compare groups</small>
              </label>
              <label className="tool-checkbox">
                <input
                  type="checkbox"
                  checked={mcpTools.reports}
                  onChange={(e) => setMcpTools({ ...mcpTools, reports: e.target.checked })}
                />
                <FileText size={16} />
                <span>Report Tools</span>
                <small>Generate reports and stats</small>
              </label>
              <label className="tool-checkbox">
                <input
                  type="checkbox"
                  checked={mcpTools.commands}
                  onChange={(e) => setMcpTools({ ...mcpTools, commands: e.target.checked })}
                />
                <Terminal size={16} />
                <span>Command Tools</span>
                <small>Generate API commands and scripts</small>
              </label>
            </div>
            <p className="form-hint">
              All tools are read-only. The AI cannot modify data, only query it and generate commands for users to execute.
            </p>
          </div>
        )}
      </div>

      {/* AI Role Configuration */}
      {enableMcp && (
        <div className="ai-settings-section">
          <div className="section-title">
            <Shield size={16} />
            <span>AI Role & Permissions</span>
          </div>
          <p className="section-description">
            Control what the AI assistant can do. Choose the appropriate permission level for your organization.
          </p>

          <div className="role-selector">
            <label
              className={`role-option ${aiRole === 'viewer' ? 'selected' : ''}`}
              onClick={() => setAiRole('viewer')}
            >
              <input
                type="radio"
                name="aiRole"
                value="viewer"
                checked={aiRole === 'viewer'}
                onChange={() => setAiRole('viewer')}
              />
              <div className="role-icon viewer">
                <UserCheck size={20} />
              </div>
              <div className="role-info">
                <strong>Viewer</strong>
                <span className="role-badge safe">Safest</span>
                <p>Read-only access. Can query data and provide command syntax, but cannot execute any operations.</p>
                <ul className="role-permissions">
                  <li className="can">Query users, groups, sync status</li>
                  <li className="can">Search documentation and commands</li>
                  <li className="cannot">Cannot execute any commands</li>
                  <li className="cannot">Cannot modify any data</li>
                </ul>
              </div>
            </label>

            <label
              className={`role-option ${aiRole === 'operator' ? 'selected' : ''}`}
              onClick={() => setAiRole('operator')}
            >
              <input
                type="radio"
                name="aiRole"
                value="operator"
                checked={aiRole === 'operator'}
                onChange={() => setAiRole('operator')}
              />
              <div className="role-icon operator">
                <UserCog size={20} />
              </div>
              <div className="role-info">
                <strong>Operator</strong>
                <span className="role-badge moderate">Moderate</span>
                <p>Can query data and execute safe read operations. Cannot create, modify, or delete records.</p>
                <ul className="role-permissions">
                  <li className="can">Query users, groups, sync status</li>
                  <li className="can">Trigger data synchronization</li>
                  <li className="can">Execute read-only commands</li>
                  <li className="cannot">Cannot create/modify/delete data</li>
                </ul>
              </div>
            </label>

            <label
              className={`role-option ${aiRole === 'admin' ? 'selected' : ''}`}
              onClick={() => setAiRole('admin')}
            >
              <input
                type="radio"
                name="aiRole"
                value="admin"
                checked={aiRole === 'admin'}
                onChange={() => setAiRole('admin')}
              />
              <div className="role-icon admin">
                <Shield size={20} />
              </div>
              <div className="role-info">
                <strong>Administrator</strong>
                <span className="role-badge caution">Use with caution</span>
                <p>Full access to all operations. Can query data and execute any command on behalf of users.</p>
                <ul className="role-permissions">
                  <li className="can">Full read access to all data</li>
                  <li className="can">Create, modify, delete users</li>
                  <li className="can">Manage groups and memberships</li>
                  <li className="warning">Will confirm destructive actions</li>
                </ul>
              </div>
            </label>
          </div>
        </div>
      )}

      {/* System Prompt Configuration */}
      <div className="ai-settings-section">
        <div className="section-title">
          <MessageSquare size={16} />
          <span>System Prompt</span>
          <span className="optional-badge">Optional</span>
        </div>
        <p className="section-description">
          The instructions the assistant is given at the start of every conversation. Helios has a built-in prompt; switch this on to edit your own copy of it.
        </p>

        <div className="checkbox-group">
          <label className="checkbox-label">
            <input
              type="checkbox"
              checked={useCustomPrompt}
              onChange={(e) => toggleCustomPrompt(e.target.checked)}
            />
            <span className="checkbox-text">Use custom system prompt</span>
          </label>
        </div>

        {useCustomPrompt && (
          <div className="form-group">
            <label>Custom System Prompt</label>
            <textarea
              value={customSystemPrompt}
              onChange={(e) => setCustomSystemPrompt(e.target.value)}
              placeholder="You are a helpful AI assistant for Helios..."
              rows={14}
              className="system-prompt-textarea"
            />
            <p className="form-hint">
              Starts as a copy of the built-in prompt. Keep the line <code>{'{{commands}}'}</code>: Helios replaces it with the current list of console commands, so the assistant only suggests commands that exist. Save to apply.
            </p>
            <button type="button" className="btn-secondary" onClick={resetPromptToDefault}>
              Reset to default
            </button>
          </div>
        )}
      </div>

      <div className="ai-settings-section">
        <div className="section-title">
          <Activity size={16} />
          <span>Usage Limits</span>
        </div>

        <div className="form-row">
          <div className="form-group half">
            <label>Max tokens per request</label>
            <input
              type="number"
              value={maxTokensPerRequest}
              onChange={(e) => setMaxTokensPerRequest(parseInt(e.target.value) || 4096)}
              min={100}
              max={128000}
            />
          </div>

          <div className="form-group half">
            <label>Temperature</label>
            <input
              type="number"
              value={temperature}
              onChange={(e) => setTemperature(parseFloat(e.target.value) || 0.7)}
              min={0}
              max={2}
              step={0.1}
            />
          </div>
        </div>

        <div className="form-row">
          <div className="form-group half">
            <label>Requests per minute limit</label>
            <input
              type="number"
              value={requestsPerMinuteLimit}
              onChange={(e) => setRequestsPerMinuteLimit(parseInt(e.target.value) || 20)}
              min={1}
              max={1000}
            />
          </div>

          <div className="form-group half">
            <label>Tokens per day limit</label>
            <input
              type="number"
              value={tokensPerDayLimit}
              onChange={(e) => setTokensPerDayLimit(parseInt(e.target.value) || 100000)}
              min={1000}
              max={10000000}
            />
          </div>
        </div>
      </div>

      {usageError && (
        <div className="ai-settings-error" role="alert">
          <XCircle size={16} />
          <span>The usage figures could not be loaded: {usageError}</span>
        </div>
      )}

      {usageStats && usageStats.total_requests > 0 && (
        <div className="ai-settings-section">
          <div className="section-title">
            <Activity size={16} />
            <span>Usage (Last 30 Days)</span>
            {onViewUsage && (
              <button className="view-usage-btn" onClick={onViewUsage}>
                <BarChart3 size={14} />
                <span>View Detailed Usage</span>
                <ExternalLink size={12} />
              </button>
            )}
          </div>

          <div className="usage-stats-grid">
            <div className="usage-stat">
              <div className="usage-stat-value">{usageStats.total_requests.toLocaleString()}</div>
              <div className="usage-stat-label">Total Requests</div>
            </div>
            <div className="usage-stat">
              <div className="usage-stat-value">{usageStats.total_tokens.toLocaleString()}</div>
              <div className="usage-stat-label">Total Tokens</div>
            </div>
            <div className="usage-stat">
              <div className="usage-stat-value">{usageStats.avg_latency_ms}ms</div>
              <div className="usage-stat-label">Avg Latency</div>
            </div>
            <div className="usage-stat">
              <div className="usage-stat-value">{(usageStats.error_rate * 100).toFixed(1)}%</div>
              <div className="usage-stat-label">Error Rate</div>
            </div>
          </div>
        </div>
      )}

      <div className="ai-settings-footer">
        <button
          className="btn-primary"
          onClick={handleSave}
          disabled={isSaving || !primaryEndpointUrl || !primaryModel}
        >
          {isSaving ? (
            <><Loader2 className="spin" size={16} /> Saving...</>
          ) : (
            <><Save size={16} /> Save Configuration</>
          )}
        </button>
      </div>
    </div>
  );
}

export default AISettings;

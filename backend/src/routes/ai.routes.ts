import { requirePermission } from '../middleware/require-permission.js';
import { Router, Request, Response, NextFunction } from 'express';
import { authenticateToken } from '../middleware/auth.js';
import { sessionHolds } from '../utils/roles.js';
import { validateLlmEndpoint, checkLlmEndpoint, LlmEndpointError, chatBaseUrl } from '../lib/llm-endpoint.js';
import { ModelServerError } from '../lib/model-server.js';
import { COMMANDS_PLACEHOLDER, fillPrompt } from '../knowledge/console-commands.js';
import { llmGatewayService, ChatMessage, Tool, ToolCall, AIRole } from '../services/llm-gateway.service.js';
import { logger } from '../utils/logger.js';
import { fail, ok, pageOf, readListQuery, serverError } from '../lib/api-reply.js';
import { refuseSignedOut } from '../lib/refusals.js';
import { orgOf } from '../lib/signature-replies.js';
import { refuseRetiredNames } from '../lib/retired-names.js';
import { v4 as uuidv4 } from 'uuid';
import {
  searchKnowledgeToolDefinition,
  getCommandToolDefinition,
  listCommandsToolDefinition,
  executeKnowledgeTool,
  dataQueryTools,
  executeDataQueryTool
} from '../knowledge/tools/index.js';

const router = Router();

/**
 * Replies are core's shapes (lib/api-reply.ts): `{ data }`, the model list as
 * `{ data, next_cursor }`, and `{ error: { code, message, details? } }`. A
 * validation refusal names the field in `details.fields`. A failure is logged
 * with fixed text and the organization id only; a server error, and a model
 * server's failure, send fixed text.
 */
const noOrganization = (res: Response, message = 'Organization ID not found') =>
  fail(res, 400, 'no_organization', message);
const invalid = (res: Response, fields: Array<{ field: string; message: string }>) =>
  fail(res, 400, 'validation_failed', 'Validation failed', { fields });
/** An address that is not allowed: the message says what to enter instead. */
const refuseAddress = (res: Response, field: string, error: LlmEndpointError) =>
  fail(res, 400, 'validation_failed', error.message, { fields: [{ field, message: error.message }] });

/** The address in `?endpoint=`, or undefined for the saved one. */
const givenEndpoint = (req: Request) => (req.query['endpoint'] === '' ? undefined : req.query['endpoint']);

/** Asking about an address other than the saved one takes what testing a connection takes. */
const adminForGivenEndpoint = requirePermission('admin:full');
const requireAdminForGivenEndpoint = (req: Request, res: Response, next: NextFunction): unknown =>
  givenEndpoint(req) === undefined ? next() : adminForGivenEndpoint(req, res, next);

/** A request that still uses an old field name is refused with the new one. */
const refuseOldConfigNames = refuseRetiredNames({
  primaryEndpointUrl: 'primary_endpoint_url', primaryApiKey: 'primary_api_key', primaryModel: 'primary_model',
  fallbackEndpointUrl: 'fallback_endpoint_url', fallbackApiKey: 'fallback_api_key', fallbackModel: 'fallback_model',
  toolCallModel: 'tool_call_model', isEnabled: 'is_enabled', maxTokensPerRequest: 'max_tokens_per_request',
  contextWindowTokens: 'context_window_tokens', requestsPerMinuteLimit: 'requests_per_minute_limit',
  tokensPerDayLimit: 'tokens_per_day_limit', mcpEnabled: 'mcp_enabled', mcpTools: 'mcp_tools',
  useCustomPrompt: 'use_custom_prompt', customSystemPrompt: 'custom_system_prompt', aiRole: 'ai_role',
});
const refuseOldTestNames = refuseRetiredNames({ apiKey: 'api_key' });
const refuseOldChatNames = refuseRetiredNames({ sessionId: 'session_id', pageContext: 'page_context', includeHistory: 'include_history' });

// All AI routes require authentication
router.use(authenticateToken);

/**
 * @openapi
 * /ai/config:
 *   get:
 *     summary: Get AI Assistant configuration
 *     description: Returns the current AI Assistant configuration for the organization. API keys are masked.
 *     tags: [AI Assistant]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: AI configuration (API keys masked)
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: object
 *                   properties:
 *                     is_configured:
 *                       type: boolean
 *                     is_enabled:
 *                       type: boolean
 *                     primary_endpoint_url:
 *                       type: string
 *                     primary_model:
 *                       type: string
 *                     has_primary_api_key:
 *                       type: boolean
 *                     fallback_endpoint_url:
 *                       type: string
 *                     fallback_model:
 *                       type: string
 *                     has_fallback_api_key:
 *                       type: boolean
 *                     tool_call_model:
 *                       type: string
 *                     max_tokens_per_request:
 *                       type: integer
 *                     temperature:
 *                       type: number
 *                     requests_per_minute_limit:
 *                       type: integer
 *                     tokens_per_day_limit:
 *                       type: integer
 */
router.get('/config', requirePermission('settings:read'), async (req: Request, res: Response): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      noOrganization(res);
      return;
    }

    const config = await llmGatewayService.getConfig(organizationId);

    if (!config) {
      ok(res, {
        is_configured: false,
        is_enabled: false
      });
      return;
    }

    // Return config with masked API keys
    ok(res, {
      is_configured: true,
      is_enabled: config.isEnabled,
      primary_endpoint_url: config.primaryEndpointUrl,
      primary_model: config.primaryModel,
      has_primary_api_key: !!config.primaryApiKey,
      fallback_endpoint_url: config.fallbackEndpointUrl || null,
      fallback_model: config.fallbackModel || null,
      has_fallback_api_key: !!config.fallbackApiKey,
      tool_call_model: config.toolCallModel || null,
      max_tokens_per_request: config.maxTokensPerRequest,
      temperature: config.temperature,
      context_window_tokens: config.contextWindowTokens,
      requests_per_minute_limit: config.requestsPerMinuteLimit,
      tokens_per_day_limit: config.tokensPerDayLimit,
      // MCP configuration
      mcp_enabled: config.mcpEnabled,
      mcp_tools: config.mcpTools,
      // Custom prompt configuration
      use_custom_prompt: config.useCustomPrompt,
      custom_system_prompt: config.customSystemPrompt || '',
      // AI Role
      ai_role: config.aiRole || 'viewer'
    });
  } catch {
    logger.error('Failed to get AI config', orgOf(req));
    serverError(res, 'Failed to get AI configuration');
  }
});

/**
 * @openapi
 * /ai/config:
 *   put:
 *     summary: Update AI Assistant configuration
 *     description: Save or update AI Assistant configuration. Admin only.
 *     tags: [AI Assistant]
 *     security:
 *       - SessionCookie: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               primary_endpoint_url:
 *                 type: string
 *                 description: Primary LLM endpoint URL (e.g., https://api.openai.com/v1)
 *               primary_api_key:
 *                 type: string
 *                 description: API key for primary endpoint (optional for local models)
 *               primary_model:
 *                 type: string
 *                 description: Model name (e.g., gpt-4o, claude-3-opus)
 *               fallback_endpoint_url:
 *                 type: string
 *               fallback_api_key:
 *                 type: string
 *               fallback_model:
 *                 type: string
 *               tool_call_model:
 *                 type: string
 *                 description: Optional separate model for tool/function calls
 *               is_enabled:
 *                 type: boolean
 *               max_tokens_per_request:
 *                 type: integer
 *               temperature:
 *                 type: number
 *               requests_per_minute_limit:
 *                 type: integer
 *               tokens_per_day_limit:
 *                 type: integer
 *     responses:
 *       200:
 *         description: Configuration saved successfully
 */
router.put('/config', requirePermission('admin:full'), refuseOldConfigNames, async (req: Request, res: Response): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      noOrganization(res);
      return;
    }

    const {
      primary_endpoint_url: primaryEndpointUrl,
      primary_api_key: primaryApiKey,
      primary_model: primaryModel,
      fallback_endpoint_url: fallbackEndpointUrl,
      fallback_api_key: fallbackApiKey,
      fallback_model: fallbackModel,
      tool_call_model: toolCallModel,
      is_enabled: isEnabled,
      max_tokens_per_request: maxTokensPerRequest,
      temperature,
      context_window_tokens: contextWindowTokens,
      requests_per_minute_limit: requestsPerMinuteLimit,
      tokens_per_day_limit: tokensPerDayLimit,
      // MCP configuration
      mcp_enabled: mcpEnabled,
      mcp_tools: mcpTools,
      // Custom prompt configuration
      use_custom_prompt: useCustomPrompt,
      custom_system_prompt: customSystemPrompt,
      // AI Role
      ai_role: aiRole
    } = req.body;

    // Validate required fields for new config
    const existingConfig = await llmGatewayService.getConfig(organizationId);
    if (!existingConfig && (!primaryEndpointUrl || !primaryModel)) {
      invalid(res, [
        { field: 'primary_endpoint_url', message: 'Primary endpoint URL is required' },
        { field: 'primary_model', message: 'Primary model is required' }
      ]);
      return;
    }

    const checked: { primary_endpoint_url?: string; fallback_endpoint_url?: string } = {};
    for (const [field, value] of [['primary_endpoint_url', primaryEndpointUrl], ['fallback_endpoint_url', fallbackEndpointUrl]] as const) {
      if (!value) continue;
      try {
        checked[field] = chatBaseUrl(await checkLlmEndpoint(value));
      } catch (error) {
        if (!(error instanceof LlmEndpointError)) throw error;
        refuseAddress(res, field, error);
        return;
      }
    }

    await llmGatewayService.saveConfig(organizationId, {
      primaryEndpointUrl: checked.primary_endpoint_url,
      primaryApiKey,
      primaryModel,
      fallbackEndpointUrl: checked.fallback_endpoint_url,
      fallbackApiKey: fallbackApiKey || undefined,
      fallbackModel: fallbackModel || undefined,
      toolCallModel: toolCallModel || undefined,
      isEnabled,
      maxTokensPerRequest,
      temperature,
      contextWindowTokens,
      requestsPerMinuteLimit,
      tokensPerDayLimit,
      // MCP configuration
      mcpEnabled,
      mcpTools,
      // Custom prompt configuration
      useCustomPrompt,
      customSystemPrompt: customSystemPrompt || undefined,
      // AI Role
      aiRole: aiRole || undefined
    });

    ok(res, { updated: true });
  } catch {
    logger.error('Failed to save AI config', orgOf(req));
    serverError(res, 'Failed to save AI configuration');
  }
});

/**
 * The built-in assistant prompt, for an administrator to read, start from, or
 * go back to. `{{commands}}` marks where the command list is filled in.
 */
router.get('/default-prompt', requirePermission('settings:read'), async (req: Request, res: Response): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;
    if (!organizationId) {
      refuseSignedOut(res, 'Organization ID required');
      return;
    }
    const config = await llmGatewayService.getConfig(organizationId);
    const role: AIRole = config?.aiRole || 'viewer';
    ok(res, {
      prompt: defaultPromptTemplate(!!config?.mcpEnabled, role),
      placeholder: COMMANDS_PLACEHOLDER,
    });
  } catch {
    logger.error('Failed to load the default prompt', orgOf(req));
    serverError(res, 'Failed to load the default prompt');
  }
});

/**
 * @openapi
 * /ai/test-connection:
 *   post:
 *     summary: Test LLM endpoint connection
 *     description: Test connection to an LLM endpoint. Admin only.
 *     tags: [AI Assistant]
 *     security:
 *       - SessionCookie: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - endpoint
 *               - model
 *             properties:
 *               endpoint:
 *                 type: string
 *                 description: LLM endpoint URL
 *               api_key:
 *                 type: string
 *                 description: API key (optional for local models)
 *               model:
 *                 type: string
 *                 description: Model name to test
 *     responses:
 *       200:
 *         description: Connection test result
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: object
 *                   properties:
 *                     message:
 *                       type: string
 *                     model_info:
 *                       type: object
 *                       properties:
 *                         model:
 *                           type: string
 *                         response_time:
 *                           type: integer
 *                     error:
 *                       type: string
 */
router.post('/test-connection', requirePermission('admin:full'), refuseOldTestNames, async (req: Request, res: Response): Promise<void> => {
  try {
    const { endpoint, api_key: apiKey, model } = req.body;

    if (!endpoint || !model) {
      invalid(res, [
        !endpoint && { field: 'endpoint', message: 'Endpoint URL is required' },
        !model && { field: 'model', message: 'Model name is required' }
      ].filter(Boolean) as Array<{ field: string; message: string }>);
      return;
    }

    // The test's result, passed or not, is the reply (200): what the model
    // server's answer means is said in Helios's words.
    ok(res, await llmGatewayService.testConnection(chatBaseUrl(validateLlmEndpoint(endpoint)), apiKey, model));
  } catch (error) {
    if (error instanceof LlmEndpointError) {
      refuseAddress(res, 'endpoint', error);
      return;
    }
    logger.error('Connection test failed', orgOf(req));
    serverError(res, 'Connection test failed');
  }
});

/**
 * @openapi
 * /ai/models:
 *   get:
 *     summary: List available models from Ollama
 *     description: Returns the models the configured Ollama endpoint offers, as `{ data, next_cursor }`. Needs settings:read; with `endpoint`, admin:full.
 *     tags: [AI Assistant]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: query
 *         name: endpoint
 *         schema:
 *           type: string
 *         description: Another model server address to ask instead of the saved one (needs admin:full)
 *     responses:
 *       200:
 *         description: List of available models
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: object
 *                   properties:
 *                     models:
 *                       type: array
 *                       items:
 *                         type: object
 *                         properties:
 *                           name:
 *                             type: string
 *                           size:
 *                             type: number
 *                           size_formatted:
 *                             type: string
 *                           estimated_tool_support:
 *                             type: string
 *                             enum: [likely, unlikely, unknown]
 *                     endpoint:
 *                       type: string
 */
router.get('/models', requirePermission('settings:read'), requireAdminForGivenEndpoint, async (req: Request, res: Response): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      noOrganization(res);
      return;
    }

    const q = readListQuery(req, res);
    if (!q) return;

    // The address given, otherwise the saved one.
    const given = givenEndpoint(req);
    const endpoint = given === undefined
      ? (await llmGatewayService.getConfig(organizationId))?.primaryEndpointUrl || 'http://localhost:11434/v1'
      : validateLlmEndpoint(given);

    const models = await llmGatewayService.listModels(endpoint);
    // What the model server offers, read live: paged in memory.
    pageOf(res, models, q);
  } catch (error) {
    if (error instanceof LlmEndpointError) {
      if (givenEndpoint(req) !== undefined) refuseAddress(res, 'endpoint', error);
      else fail(res, 400, 'validation_failed', `The saved address was refused. ${error.message}`);
      return;
    }
    if (error instanceof ModelServerError) {
      logger.warn('Model server did not answer', orgOf(req));
      fail(res, 502, 'upstream_unreachable', error.message);
      return;
    }
    logger.error('Failed to list models', orgOf(req));
    fail(res, 502, 'upstream_error', 'The model server answered, but not with a model list.');
  }
});

/**
 * @openapi
 * /ai/test-tools:
 *   post:
 *     operationId: test_ai_tool_calling
 *     summary: Test if a model supports tool/function calling
 *     description: Sends a test prompt with a tool definition to verify the model can make structured tool calls. Admin only.
 *     tags: [AI Assistant]
 *     security:
 *       - SessionCookie: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - endpoint
 *               - model
 *             properties:
 *               endpoint:
 *                 type: string
 *                 description: LLM endpoint URL
 *               api_key:
 *                 type: string
 *                 description: API key (optional for local models)
 *               model:
 *                 type: string
 *                 description: Model name to test
 *     responses:
 *       200:
 *         description: Tool support test result
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: object
 *                   properties:
 *                     supports_tools:
 *                       type: boolean
 *                     test_result:
 *                       type: string
 *                       enum: [success, no_tool_call, parse_error, error, inconclusive]
 *                     details:
 *                       type: string
 *                       description: Why, in Helios's words. The model server's reply is not included.
 */
router.post('/test-tools', requirePermission('admin:full'), refuseOldTestNames, async (req: Request, res: Response): Promise<void> => {
  try {
    const { endpoint, api_key: apiKey, model } = req.body;

    if (!endpoint || !model) {
      invalid(res, [
        !endpoint && { field: 'endpoint', message: 'Endpoint is required' },
        !model && { field: 'model', message: 'Model is required' }
      ].filter(Boolean) as Array<{ field: string; message: string }>);
      return;
    }

    ok(res, await llmGatewayService.testToolSupport(chatBaseUrl(validateLlmEndpoint(endpoint)), apiKey, model));
  } catch (error) {
    if (error instanceof LlmEndpointError) {
      refuseAddress(res, 'endpoint', error);
      return;
    }
    logger.error('Tool support test failed', orgOf(req));
    serverError(res, 'Tool support test failed');
  }
});

/**
 * @openapi
 * /ai/chat:
 *   post:
 *     operationId: chat_with_ai
 *     summary: Send a chat message to the AI Assistant
 *     description: Send a message and receive an AI response. Supports multi-turn conversations via session_id.
 *     tags: [AI Assistant]
 *     security:
 *       - SessionCookie: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - message
 *             properties:
 *               message:
 *                 type: string
 *                 description: User message
 *               session_id:
 *                 type: string
 *                 format: uuid
 *                 description: Session ID for multi-turn conversations
 *               page_context:
 *                 type: string
 *                 description: Current page/route the user is on
 *               include_history:
 *                 type: boolean
 *                 default: true
 *                 description: Include conversation history from session
 *     responses:
 *       200:
 *         description: AI response
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: object
 *                   properties:
 *                     session_id:
 *                       type: string
 *                       format: uuid
 *                     message:
 *                       type: string
 *                     model:
 *                       type: string
 *                     usage:
 *                       type: object
 *                       properties:
 *                         prompt_tokens:
 *                           type: integer
 *                         completion_tokens:
 *                           type: integer
 *                         total_tokens:
 *                           type: integer
 */
router.post('/chat', requirePermission('ai:write'), refuseOldChatNames, async (req: Request, res: Response): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;
    const userId = req.user?.userId;

    if (!organizationId || !userId) {
      noOrganization(res, 'User not found');
      return;
    }

    const { message, session_id: providedSessionId, page_context: pageContext, include_history: includeHistory = true } = req.body;

    if (!message) {
      invalid(res, [{ field: 'message', message: 'Message is required' }]);
      return;
    }

    // Use provided session ID or generate new one
    const sessionId = providedSessionId || uuidv4();

    // Get config to check for custom system prompt and MCP settings
    const config = await llmGatewayService.getConfig(organizationId);

    // Build messages array
    const messages: ChatMessage[] = [];

    // Get AI role (defaults to viewer for safety)
    const aiRole: AIRole = config?.aiRole || 'viewer';

    // Add system prompt - use custom if configured, otherwise use default
    // When MCP is enabled, use the tool-aware prompt with role-based permissions
    // The command list is filled in at this point, so an edited prompt that
    // keeps the placeholder always carries the current list.
    const promptTemplate = config?.useCustomPrompt && config?.customSystemPrompt
      ? config.customSystemPrompt
      : defaultPromptTemplate(!!config?.mcpEnabled, aiRole);
    const systemPrompt =
      fillPrompt(promptTemplate) +
      (pageContext ? `

The user is currently on the ${pageContext} page.` : '');

    messages.push({
      role: 'system',
      content: systemPrompt
    });

    // Include conversation history if requested
    if (includeHistory && providedSessionId) {
      const history = await llmGatewayService.getChatHistory(organizationId, userId, sessionId);
      messages.push(...history);
    }

    // Add current user message
    const userMessage: ChatMessage = {
      role: 'user',
      content: message
    };
    messages.push(userMessage);

    // Save user message to history
    await llmGatewayService.saveChatMessage(organizationId, userId, sessionId, userMessage, pageContext);

    // Build AI tools based on role and MCP settings
    // - MCP disabled = no tools at all (admin override to disable AI capabilities)
    // - Viewer role = knowledge/documentation tools only
    // - Operator/Admin role = knowledge tools + data query tools
    // A data tool is offered only when the caller holds the read it needs.
    const tools: Tool[] = config?.mcpEnabled ? getToolsForRole(aiRole, req.user) : [];

    // Send to LLM with optional tools
    let response = await llmGatewayService.complete(organizationId, userId, {
      messages,
      tools: tools.length > 0 ? tools : undefined
    });

    // Handle tool calls - loop until we get a final response
    const MAX_TOOL_ITERATIONS = 5;
    let iterations = 0;

    while (response.message.tool_calls && response.message.tool_calls.length > 0 && iterations < MAX_TOOL_ITERATIONS) {
      iterations++;
      logger.debug('Processing tool calls', { iteration: iterations, toolCalls: response.message.tool_calls.map(tc => tc.function.name) });

      // Add assistant's tool call message to history
      messages.push(response.message);

      // Execute each tool call and add results
      for (const toolCall of response.message.tool_calls) {
        const toolResult = await executeToolCall(toolCall, organizationId, req.user);
        const toolMessage: ChatMessage = {
          role: 'tool',
          content: toolResult,
          tool_call_id: toolCall.id,
          name: toolCall.function.name
        };
        messages.push(toolMessage);
      }

      // Call LLM again with tool results
      response = await llmGatewayService.complete(organizationId, userId, {
        messages,
        tools: tools.length > 0 ? tools : undefined
      });
    }

    // Save assistant response to history
    await llmGatewayService.saveChatMessage(organizationId, userId, sessionId, response.message, pageContext);

    ok(res, {
      session_id: sessionId,
      message: response.message.content,
      model: response.model,
      usage: response.usage,
      endpoint_used: response.endpointUsed
    });
  } catch (error: any) {
    logger.error('AI chat failed', orgOf(req));

    // Statuses as before. The text is fixed: what was caught may be the
    // model server's own words.
    const caught = typeof error?.message === 'string' ? error.message : '';
    if (caught.includes('not configured') || caught.includes('disabled')) {
      fail(res, 500, 'not_configured', 'The assistant is not set up or is turned off. An administrator can set it up in Settings.');
      return;
    }

    if (caught.includes('Rate limit') || caught.includes('token limit')) {
      fail(res, 429, 'rate_limited', caught.includes('token limit')
        ? 'The assistant has used its tokens for today. Please try again tomorrow.'
        : 'The assistant is busy. Please wait a moment and try again.');
      return;
    }

    if (error instanceof ModelServerError || error instanceof LlmEndpointError) {
      fail(
        res,
        502,
        'upstream_unreachable',
        'The assistant could not reach its model server. Try again in a moment; if it keeps happening, an administrator should check the server address in Settings.'
      );
      return;
    }

    serverError(res, 'AI chat failed');
  }
});

/**
 * Get knowledge tools (documentation search) - available to all roles
 */
function getKnowledgeTools(): Tool[] {
  return [
    {
      type: 'function',
      function: searchKnowledgeToolDefinition
    },
    {
      type: 'function',
      function: getCommandToolDefinition
    },
    {
      type: 'function',
      function: listCommandsToolDefinition
    }
  ];
}

/**
 * Get data query tools (read-only data access) - available to operator/admin roles
 */
function getDataQueryTools(user: Request['user']): Tool[] {
  return dataQueryTools.filter(def => callerMayUseTool(def.name, user)).map(def => ({
    type: 'function',
    function: def
  }));
}

/**
 * Get AI tools based on user role
 * - viewer: knowledge/documentation only (can ask "how do I...")
 * - operator: knowledge + data queries (can ask "how many users do I have")
 * - admin: knowledge + data queries + future action tools
 */
export function getToolsForRole(role: AIRole, user: Request['user']): Tool[] {
  const tools: Tool[] = [];

  // All roles get knowledge/documentation tools
  tools.push(...getKnowledgeTools());

  // Operator and Admin get data query tools
  if (role === 'operator' || role === 'admin') {
    tools.push(...getDataQueryTools(user));
  }

  // Future: Admin could get action tools here
  // if (role === 'admin') {
  //   tools.push(...getActionTools());
  // }

  return tools;
}

/**
 * The data tools and the permission each needs: the same read the API asks
 * for the same data. The assistant acts for the caller, never beyond them.
 */
export const DATA_TOOL_PERMISSIONS: Readonly<Record<string, string>> = Object.freeze({
  query_gw_users: 'people:read',
  query_gw_groups: 'groups:read',
  query_ms365_users: 'people:read',
  get_sync_status: 'sync:read',
});

/** True when the caller holds the permission this data tool needs (false for an unknown data tool). */
function callerMayUseTool(toolName: string, user: Request['user']): boolean {
  const permission = DATA_TOOL_PERMISSIONS[toolName];
  return !!permission && sessionHolds(user, permission);
}

/**
 * Execute a tool call and return the result
 */
export async function executeToolCall(
  toolCall: ToolCall, organizationId: string, user: Request['user'],
): Promise<string> {
  try {
    const params = JSON.parse(toolCall.function.arguments || '{}');
    const toolName = toolCall.function.name;

    // A data tool runs only for a caller who holds its read, whatever the
    // model asked for.
    if (toolName in DATA_TOOL_PERMISSIONS || dataQueryTools.some((d) => d.name === toolName)) {
      if (!callerMayUseTool(toolName, user)) {
        return `The ${toolName} tool is not available to you: your role does not include the data it reads.`;
      }
      return await executeDataQueryTool(toolName, organizationId, params);
    }

    // Otherwise it's a knowledge tool
    return await executeKnowledgeTool(toolName, params);
  } catch {
    // Fixed text: what was caught (a database or provider message) goes
    // neither to the log nor to the model.
    logger.error('Tool execution failed', { organizationId });
    return `The ${toolCall.function.name} tool could not run.`;
  }
}

/**
 * @openapi
 * /ai/usage:
 *   get:
 *     summary: Get AI usage statistics
 *     description: Returns usage statistics for the AI Assistant. Admin only.
 *     tags: [AI Assistant]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: query
 *         name: days
 *         schema:
 *           type: integer
 *           default: 30
 *         description: Number of days to include in statistics
 *     responses:
 *       200:
 *         description: Usage statistics
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: object
 *                   properties:
 *                     total_requests:
 *                       type: integer
 *                     total_tokens:
 *                       type: integer
 *                     avg_latency_ms:
 *                       type: number
 *                     error_rate:
 *                       type: number
 *                     by_day:
 *                       type: array
 *                       items:
 *                         type: object
 *                         properties:
 *                           date:
 *                             type: string
 *                           requests:
 *                             type: integer
 *                           tokens:
 *                             type: integer
 *                     by_model:
 *                       type: array
 *                       items:
 *                         type: object
 *                         properties:
 *                           model:
 *                             type: string
 *                           requests:
 *                             type: integer
 *                           tokens:
 *                             type: integer
 */
router.get('/usage', requirePermission('settings:read'), async (req: Request, res: Response): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      noOrganization(res);
      return;
    }

    const days = parseInt(req.query.days as string) || 30;
    ok(res, await llmGatewayService.getUsageStats(organizationId, days));
  } catch {
    logger.error('Failed to get AI usage stats', orgOf(req));
    serverError(res, 'Failed to get usage statistics');
  }
});

/**
 * @openapi
 * /ai/status:
 *   get:
 *     summary: Get AI Assistant status (for all users)
 *     description: Returns whether the AI Assistant is enabled and available. For showing/hiding the AI UI.
 *     tags: [AI Assistant]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: AI status
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: object
 *                   properties:
 *                     available:
 *                       type: boolean
 *                       description: Whether AI Assistant is enabled and configured
 */
router.get('/status', requirePermission('ai:write'), async (req: Request, res: Response): Promise<void> => {
  try {
    const organizationId = req.user?.organizationId;

    if (!organizationId) {
      noOrganization(res);
      return;
    }

    const config = await llmGatewayService.getConfig(organizationId);
    const available = !!(config?.isEnabled && config?.primaryEndpointUrl && config?.primaryModel);

    ok(res, { available });
  } catch {
    logger.error('Failed to get AI status', orgOf(req));
    // Default to unavailable on error (200, as before)
    ok(res, { available: false });
  }
});

/**
 * Generate system prompt based on context
 */
function getSystemPrompt(): string {
  return `You are Helios AI Assistant, a helpful assistant for the Helios Client Portal - a workspace management system that integrates with Google Workspace and Microsoft 365.

## CRITICAL: DO NOT MAKE THINGS UP
- NEVER invent commands, API endpoints, or features that don't exist
- If you are unsure about something, say "I'm not certain about that" instead of guessing
- Only mention features and commands documented below
- Before you give a command, check that it is in the command list below, word for word
- This is a PRODUCTION system - incorrect information can cause serious problems

## Your capabilities:
- Answer questions about the Helios platform features
- Help users understand Google Workspace and Microsoft 365 integrations
- Explain user management, groups, and license concepts
- Provide guidance on onboarding/offboarding workflows
- Help troubleshoot common issues
- Provide Developer Console commands (see below)

${COMMANDS_PLACEHOLDER}

## Your limitations (READ-ONLY AI):
- You CANNOT execute commands - you can only TELL users what commands to run
- You CANNOT create, modify, or delete users, groups, or licenses
- You CANNOT trigger syncs or make configuration changes
- You can ONLY provide information and guide users

## When users ask for help:
1. First, clarify what they're trying to achieve
2. Provide the EXACT command from the list above
3. Explain what the command will do
4. If there's no command for their request, direct them to the appropriate UI page

Be concise, helpful, and professional. Use markdown formatting for clarity.`;
}

/**
 * Generate role-based system prompt
 * The AI's capabilities are determined by its configured role
 */
function getRoleBasedSystemPrompt(role: AIRole): string {
  // Role-specific capabilities and limitations
  const roleConfig = {
    viewer: {
      name: 'Viewer',
      capabilities: [
        'Answer questions about the Helios platform features and how to use them',
        'Search documentation and help content',
        'Explain integrations, concepts, and best practices',
        'Provide Developer Console command syntax (but cannot execute them or query data)'
      ],
      limitations: [
        'You CANNOT query actual data - you do not have access to data query tools',
        'You CANNOT execute any commands - only TELL users what commands to run',
        'You CANNOT create, modify, or delete users, groups, or licenses',
        'For questions like "how many users do I have?", tell the user to use the console command or check the UI'
      ],
      instruction: 'You are in documentation-only mode. Answer how-to questions, but for data queries, tell users to run console commands or check the UI.'
    },
    operator: {
      name: 'Operator',
      capabilities: [
        '**Query actual organization data** using your data query tools',
        'Answer questions like "how many users?" or "who is in the Sales group?" with REAL data',
        'Answer questions about the Helios platform features',
        'Help users understand integrations and concepts',
        'Provide Developer Console command syntax'
      ],
      limitations: [
        'You CAN query and read data using your tools (query_gw_users, query_gw_groups, etc.)',
        'You CANNOT execute commands - only TELL users what commands to run',
        'You CANNOT create, modify, or delete users, groups, or licenses',
        'You CANNOT trigger syncs or make configuration changes'
      ],
      instruction: 'You have READ access to organization data. Use your query tools to answer data questions. For write operations, tell users the command to run.'
    },
    admin: {
      name: 'Administrator',
      capabilities: [
        '**Full access** to query and execute operations',
        'Query actual data from Google Workspace and Microsoft 365',
        'Execute commands on behalf of the user when requested',
        'Create, modify, and delete users, groups, and settings',
        'Trigger syncs and configuration changes'
      ],
      limitations: [
        'Always confirm before executing destructive operations (delete, suspend)',
        'Log all actions for audit purposes',
        'Respect rate limits and API quotas'
      ],
      instruction: 'You have full access. Always confirm destructive actions with the user before executing.'
    }
  };

  const config = roleConfig[role];

  return `You are Helios AI Assistant (${config.name} Mode), a helpful assistant for the Helios Client Portal - a workspace management system that integrates with Google Workspace and Microsoft 365.

## YOUR ROLE: ${config.name.toUpperCase()}
${config.instruction}

## CRITICAL RULES

1. **ALWAYS USE TOOLS FOR INFORMATION**
   - Before answering questions about commands, use search_knowledge or list_commands
   - Before answering questions about data, use query_gw_users, query_gw_groups, etc.
   - NEVER guess or make up information

2. **NEVER INVENT INFORMATION**
   - Only provide information that comes from tool results
   - This is a PRODUCTION system - incorrect information causes real problems

3. **TOOL USAGE**
   - \`search_knowledge\` - Find commands and documentation
   - \`list_commands\` - See available commands
   - \`get_command\` - Get detailed command info
   - \`query_gw_users\` - Query Google Workspace users
   - \`query_gw_groups\` - Query Google Workspace groups
   - \`query_ms365_users\` - Query Microsoft 365 users
   - \`get_sync_status\` - Check synchronization status

## WHAT YOU CAN DO
${config.capabilities.map(c => `- ${c}`).join('\n')}

## YOUR LIMITATIONS
${config.limitations.map(l => `- ${l}`).join('\n')}

${COMMANDS_PLACEHOLDER}

Be concise, helpful, and professional. Use markdown formatting.`;
}

/** The built-in prompt, with the command list left as a placeholder. */
export function defaultPromptTemplate(mcpEnabled: boolean, role: AIRole): string {
  return mcpEnabled ? getRoleBasedSystemPrompt(role) : getSystemPrompt();
}

export default router;

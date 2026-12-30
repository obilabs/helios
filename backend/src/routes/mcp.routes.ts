/**
 * MCP (Model Context Protocol) Routes
 *
 * Provides endpoints for AI assistant integration:
 * - GET /api/v1/mcp/tools - List available MCP tools
 * - POST /api/v1/mcp/tools/:name - Execute a tool
 * - GET /api/v1/mcp/resources - List available resources
 * - GET /api/v1/mcp/resources/:uri - Read a resource
 *
 * Authentication: the signed-in session. Tools and resources run the API's own
 * handlers in this process as the caller (lib/in-process-request.ts), so they
 * answer exactly what the caller would get from the API: no internal token.
 *
 * Note: This is a simplified HTTP-based MCP interface.
 * For full MCP protocol support (stdio, WebSocket), see /mcp endpoint.
 *
 * @openapi
 * tags:
 *   - name: MCP
 *     description: Model Context Protocol integration for AI assistants
 */

import { requirePermission } from '../middleware/require-permission.js';
import { apiDocumentMissing, requireApiDocument } from '../middleware/require-api-document.js';
import { Router, Request, Response } from 'express';
import { authenticateToken } from '../middleware/auth.js';
import { openApiToMcpTools, getToolDefinitions, singular, OpenApiSpec } from '../mcp/openapi-converter.js';
import { swaggerSpec } from '../config/swagger.js';
import { logger } from '../utils/logger.js';
import { callApiAsCaller, type InProcessResponse } from '../lib/in-process-request.js';
import { fail, MAX_LIMIT, notFound, ok, pageOf, readListQuery, serverError } from '../lib/api-reply.js';
import { ToolCallError } from '../mcp/openapi-converter.js';

/*
 * Replies are core's shapes (lib/api-reply.ts):
 *
 *   200 { data }                 the server's description, a tool's result, a resource
 *   200 { data, next_cursor }    the tools (500 a page unless `limit` says otherwise), the resources
 *   400 invalid_request          `limit` outside 1 to 500, or a cursor this server did not issue
 *   400 tool_failed              the tool's API call was refused or could not be made;
 *                                `details.status` is that call's status when it had one
 *   404 not_found                no such tool or resource
 *   500 ambiguous_tool           more than one operation has that tool name, so none is run
 *   500 internal_error           fixed text
 *   503 unavailable              this build has no API document
 *
 * A resource read through the API answers what the API answered the caller,
 * refusals included. A failure is logged with fixed text only.
 */

const router = Router();

/** Where each MCP resource is read from: the API route a person would call. */
const RESOURCE_PATHS: Record<string, string> = {
  'helios://organization': '/api/v1/organization/current',
  'helios://users': '/api/v1/organization/users?limit=500',
  'helios://groups': '/api/v1/organization/groups?limit=500',
  'helios://departments': '/api/v1/organization/departments?limit=500',
};

// Use the already-generated OpenAPI spec from swagger config
function getOpenApiSpec(): OpenApiSpec {
  return swaggerSpec as unknown as OpenApiSpec;
}

/**
 * @openapi
 * /api/v1/mcp/info:
 *   get:
 *     summary: Get MCP server information
 *     description: |
 *       Returns information about the Helios MCP server including
 *       available tools count and resources.
 *     tags: [MCP]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: MCP server information
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 data:
 *                   type: object
 *                   properties:
 *                     name:
 *                       type: string
 *                       example: helios
 *                     version:
 *                       type: string
 *                       example: "1.0.0"
 *                     protocol:
 *                       type: string
 *                       example: "MCP/1.0"
 *                     capabilities:
 *                       type: object
 *                       properties:
 *                         tools:
 *                           type: integer
 *                           description: Number of available tools
 *                         resources:
 *                           type: integer
 *                           description: Number of available resources
 *                     description:
 *                       type: string
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/info', requirePermission('ai:write'), requireApiDocument, async (req: Request, res: Response) => {
  try {
    const spec = getOpenApiSpec();
    const tools = getToolDefinitions(spec as Parameters<typeof getToolDefinitions>[0]);

    return ok(res, {
        name: 'helios',
        version: '1.0.0',
        protocol: 'MCP/1.0',
        capabilities: {
          tools: tools.length,
          resources: 5,
        },
        description: 'Helios MCP server for AI-assisted organization management',
        documentation: '/api/v1/docs',
    });
  } catch {
    logger.error('MCP info error');
    return serverError(res, 'Failed to get MCP info');
  }
});

/**
 * @openapi
 * /api/v1/mcp/tools:
 *   get:
 *     summary: List available MCP tools
 *     description: |
 *       Returns a list of all available MCP tools that can be executed.
 *       Tools are auto-generated from the OpenAPI specification.
 *
 *       Tool naming convention:
 *       - All tools are prefixed with `helios_`
 *       - Then what the tool does and to what, in snake_case: `helios_list_groups`,
 *         `helios_delete_signature_template`, `helios_approve_lifecycle_request`
 *       - Every tool has its own name, and runs the one operation it describes
 *     tags: [MCP]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: query
 *         name: category
 *         schema:
 *           type: string
 *         description: Filter by tool category (a word in the tool names, e.g. users, groups, signatures)
 *       - in: query
 *         name: format
 *         schema:
 *           type: string
 *           enum: [full, summary]
 *           default: summary
 *         description: Response detail level
 *     responses:
 *       200:
 *         description: List of available tools
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 data:
 *                   type: object
 *                   properties:
 *                     tools:
 *                       type: array
 *                       items:
 *                         type: object
 *                         properties:
 *                           name:
 *                             type: string
 *                             example: helios_list_groups
 *                           description:
 *                             type: string
 *                             example: List groups
 *                           inputSchema:
 *                             type: object
 *                             description: JSON Schema for tool input
 *                     total:
 *                       type: integer
 *                       example: 150
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/tools', requirePermission('ai:write'), requireApiDocument, async (req: Request, res: Response) => {
  try {
    const q = readListQuery(req, res, MAX_LIMIT);
    if (!q) return;
    const { category, format = 'summary' } = req.query;
    const spec = getOpenApiSpec();
    const tools = getToolDefinitions(spec as Parameters<typeof getToolDefinitions>[0]);

    let filteredTools = tools;

    // Filter by category if provided
    if (category) {
      // "signatures" finds helios_get_signature_template too.
      const word = String(category).toLowerCase().replace(/-/g, '_');
      filteredTools = tools.filter(t => t.name.includes(word) || t.name.includes(singular(word)));
    }

    // Return summary or full details
    const toolList = format === 'full'
      ? filteredTools
      : filteredTools.map(t => ({
          name: t.name,
          description: t.description.split('\n')[0],
        }));

    return pageOf(res, toolList, q);
  } catch {
    logger.error('MCP tools list error');
    return serverError(res, 'Failed to list tools');
  }
});

/**
 * @openapi
 * /api/v1/mcp/tools/{name}:
 *   post:
 *     summary: Execute an MCP tool
 *     description: |
 *       Execute a specific MCP tool with the provided arguments.
 *       The tool must exist in the list returned by GET /api/v1/mcp/tools.
 *
 *       Example:
 *       ```json
 *       POST /api/v1/mcp/tools/helios_list_departments
 *       {
 *         "limit": 10
 *       }
 *       ```
 *     tags: [MCP]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: name
 *         required: true
 *         schema:
 *           type: string
 *         description: Tool name (e.g., helios_list_departments)
 *         example: helios_list_departments
 *     requestBody:
 *       description: Tool arguments (varies by tool)
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             additionalProperties: true
 *           example:
 *             limit: 10
 *     responses:
 *       200:
 *         description: Tool execution result
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 data:
 *                   type: object
 *                   description: Tool result (varies by tool)
 *       400:
 *         description: Invalid tool arguments
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       404:
 *         description: Tool not found
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.post('/tools/:name', requirePermission('admin:full'), requireApiDocument, async (req: Request, res: Response) => {
  try {
    const { name } = req.params;
    const args = req.body || {};

    const spec = getOpenApiSpec();
    const tools = openApiToMcpTools(
      spec as Parameters<typeof openApiToMcpTools>[0],
      (method, path, body) => callApiAsCaller(req, method, path, body)
    );

    const [tool, another] = tools.filter(t => t.name === name);
    if (!tool) {
      return notFound(res, 'Tool not found. GET /api/v1/mcp/tools lists them.');
    }
    // The build stops on a shared name. Should one get here, nothing is run.
    if (another) {
      logger.error('Two assistant tools have the same name', { tool: name });
      return fail(res, 500, 'ambiguous_tool', 'More than one operation has this tool name, so none was run.');
    }

    logger.info('MCP tool execution', { tool: name, args: Object.keys(args) });

    // Execute the tool
    const result = await tool.handler(args);

    return ok(res, result);
  } catch (error) {
    logger.error('MCP tool execution error');
    // A refusal from the API the tool called is the API's own reply text to
    // this caller; anything else is fixed text.
    if (error instanceof ToolCallError) {
      return fail(res, 400, 'tool_failed', error.message, error.status === undefined ? undefined : { status: error.status });
    }
    return fail(res, 400, 'tool_failed', 'Tool execution failed');
  }
});

/**
 * @openapi
 * /api/v1/mcp/resources:
 *   get:
 *     summary: List available MCP resources
 *     description: |
 *       Returns a list of available resources that can be read by AI assistants.
 *       Resources are read-only data sources like users, groups, and organization info.
 *     tags: [MCP]
 *     security:
 *       - SessionCookie: []
 *     responses:
 *       200:
 *         description: List of available resources
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 data:
 *                   type: object
 *                   properties:
 *                     resources:
 *                       type: array
 *                       items:
 *                         type: object
 *                         properties:
 *                           uri:
 *                             type: string
 *                             example: helios://users
 *                           name:
 *                             type: string
 *                             example: Users List
 *                           description:
 *                             type: string
 *                             example: All users in the organization
 *                           mimeType:
 *                             type: string
 *                             example: application/json
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 */
router.get('/resources', requirePermission('ai:write'), async (req: Request, res: Response) => {
  try {
    return pageOf(res, [
          {
            uri: 'helios://organization',
            name: 'Organization Info',
            description: 'Current organization details and settings',
            mimeType: 'application/json',
          },
          {
            uri: 'helios://users',
            name: 'Users List',
            description: 'All users in the organization',
            mimeType: 'application/json',
          },
          {
            uri: 'helios://groups',
            name: 'Groups List',
            description: 'All groups in the organization',
            mimeType: 'application/json',
          },
          {
            uri: 'helios://departments',
            name: 'Departments List',
            description: 'All departments in the organization',
            mimeType: 'application/json',
          },
          {
            uri: 'helios://api-schema',
            name: 'API Schema',
            description: 'OpenAPI specification for all endpoints',
            mimeType: 'application/json',
          },
        ], { limit: MAX_LIMIT, offset: 0 });
  } catch {
    logger.error('MCP resources list error');
    return serverError(res, 'Failed to list resources');
  }
});

/**
 * @openapi
 * /api/v1/mcp/resources/{uri}:
 *   get:
 *     summary: Read an MCP resource
 *     description: |
 *       Read the contents of a specific resource.
 *       The URI must match one from the resources list.
 *
 *       Available resources:
 *       - `helios://organization` - Organization info
 *       - `helios://users` - All users
 *       - `helios://groups` - All groups
 *       - `helios://departments` - All departments
 *       - `helios://api-schema` - OpenAPI spec
 *     tags: [MCP]
 *     security:
 *       - SessionCookie: []
 *     parameters:
 *       - in: path
 *         name: uri
 *         required: true
 *         schema:
 *           type: string
 *         description: Resource URI (URL encoded)
 *         example: helios://users
 *     responses:
 *       200:
 *         description: Resource contents
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 data:
 *                   type: object
 *                   description: Resource contents (varies by resource)
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       404:
 *         description: Resource not found
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
router.get('/resources/:uri(*)', requirePermission('ai:write'), async (req: Request, res: Response) => {
  try {
    const { uri } = req.params;
    const path = RESOURCE_PATHS[uri];

    let data: unknown;

    switch (uri) {
      case 'helios://organization':
      case 'helios://users':
      case 'helios://groups':
      case 'helios://departments': {
        // The caller's own answer from the API: a refusal stays a refusal.
        const answer: InProcessResponse = await callApiAsCaller(req, 'GET', path);
        if (answer.status >= 400) {
          return res.status(answer.status).json(answer.body);
        }
        data = answer.body;
        break;
      }

      case 'helios://api-schema': {
        if (!swaggerSpec) return apiDocumentMissing(res);
        data = getOpenApiSpec();
        break;
      }

      default:
        return notFound(res, 'Resource not found. GET /api/v1/mcp/resources lists them.');
    }

    return ok(res, data);
  } catch {
    logger.error('MCP resource read error');
    return serverError(res, 'Resource read failed');
  }
});

export default router;

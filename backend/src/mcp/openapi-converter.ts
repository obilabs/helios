/**
 * OpenAPI to MCP Tool Converter
 *
 * Converts OpenAPI specification endpoints to MCP tool definitions.
 * This enables AI assistants to discover and use Helios API endpoints.
 *
 * pathToToolName() is the naming rule: one operation, one name.
 *
 * @see https://github.com/modelcontextprotocol/typescript-sdk
 */

import { z } from 'zod';

/**
 * A tool call the API refused, or one that could not be made from the input.
 * `message` is the API's own reply text to the caller (or says which input is
 * missing); `status` is the refused call's status.
 */
export class ToolCallError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = 'ToolCallError';
  }
}

/**
 * MCP Tool definition structure
 */
export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: z.ZodTypeAny;
  handler: (input: unknown) => Promise<unknown>;
}

/**
 * OpenAPI path item structure (simplified)
 */
interface OpenApiPathItem {
  get?: OpenApiOperation;
  post?: OpenApiOperation;
  put?: OpenApiOperation;
  patch?: OpenApiOperation;
  delete?: OpenApiOperation;
}

interface OpenApiOperation {
  operationId?: string;
  summary?: string;
  description?: string;
  tags?: string[];
  parameters?: OpenApiParameter[];
  requestBody?: {
    required?: boolean;
    content?: {
      'application/json'?: {
        schema?: OpenApiSchema;
      };
    };
  };
  responses?: Record<string, OpenApiResponse>;
}

interface OpenApiParameter {
  name: string;
  in: 'query' | 'path' | 'header' | 'cookie';
  required?: boolean;
  description?: string;
  schema?: OpenApiSchema;
}

interface OpenApiSchema {
  type?: string;
  format?: string;
  properties?: Record<string, OpenApiSchema>;
  required?: string[];
  items?: OpenApiSchema;
  enum?: string[];
  default?: unknown;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  description?: string;
  $ref?: string;
}

interface OpenApiResponse {
  description?: string;
  content?: {
    'application/json'?: {
      schema?: OpenApiSchema;
    };
  };
}

export interface OpenApiSpec {
  openapi: string;
  info: {
    title: string;
    version: string;
  };
  paths: Record<string, OpenApiPathItem>;
  components?: {
    schemas?: Record<string, OpenApiSchema>;
  };
}

/**
 * The longest tool name. MCP clients commonly allow 64 characters for a name
 * with the server's name in front (`mcp__helios__`), which leaves 51.
 */
export const TOOL_NAME_LIMIT = 50;

/** Words that end in "s" and are not a list of things. */
const notPlural = new Set(['stats', 'settings', 'preferences', 'details', 'counts', 'metrics']);

/** `signature_templates` -> `signature_template`, `categories` -> `category`, `status` -> `status`. */
export function singular(words: string): string {
  const cut = words.lastIndexOf('_') + 1;
  const last = words.slice(cut);
  if (last === 'people') return `${words.slice(0, cut)}person`;
  if (notPlural.has(last) || /(ss|us|is)$/.test(last)) return words;
  return words.slice(0, cut) + last.replace(/ies$/, 'y').replace(/(ss|x|ch|sh)es$/, '$1').replace(/s$/, '');
}

const isPlural = (words: string): boolean => singular(words) !== words;

/**
 * The name of the tool for an operation: `helios_`, what it does, then every
 * word of its address, so the name says which thing it acts on.
 *
 *   GET    /signatures/templates                helios_list_signature_templates
 *   GET    /signatures/templates/{id}           helios_get_signature_template
 *   DELETE /bulk/templates/{id}                 helios_delete_bulk_template
 *   GET    /organization/groups/details         helios_get_groups_details
 *   GET    /security/2fa-status/{email}         helios_get_security_2fa_status_by_email
 *   POST   /lifecycle/requests/{id}/approve     helios_approve_lifecycle_request
 *   POST   /ai/test-connection                  helios_test_ai_connection
 *   PUT    /me/profile                          helios_update_my_profile
 *
 * `/api/v1`, a version inside the address and a leading `/organization` are
 * left out: they are the same for everything.
 *
 * Where that reads badly, or two operations would share a name, the
 * operation's own comment gives an `operationId` (what it does, then to what)
 * and the name is `helios_` and that. toolNameProblems() says when one is needed.
 */
export function pathToToolName(method: string, path: string, operationId?: string): string {
  if (operationId) return `helios_${operationId}`;

  const parts = path.split('/')
    .filter((part) => part && part !== 'api' && !/^v\d+$/.test(part))
    .map((part) => part.replace(/-/g, '_'));
  if (parts[0] === 'organization' && parts[1] && !parts[1].startsWith('{')) parts.shift();

  const isParameter = (part: string): boolean => part.startsWith('{');
  const lastWord = parts.map(isParameter).lastIndexOf(false);
  const last = parts[lastWord] ?? '';
  const parameter = parts[lastWord + 1]?.slice(1, -1);
  const before = parts.slice(0, lastWord).filter((part) => !isParameter(part)).map((part) => (part === 'me' ? 'my' : part));
  const verb = method.toLowerCase();

  // POST /things/{id}/approve and POST /thing/test-connection: the address says what is done.
  if (verb === 'post' && !parameter && !isPlural(last)) {
    const [action, ...rest] = last.split('_');
    return ['helios', action, ...before.map(singular), ...rest].join('_');
  }

  // /groups/details is about all the groups, /groups/{id}/members about one.
  const aboutAll = verb !== 'post' && !parameter && !isPlural(last) && !isParameter(parts[lastWord - 1] ?? '');
  const things = before.map((part, i) => (aboutAll && i === before.length - 1 ? part : singular(part)));
  things.push(parameter || verb === 'post' ? singular(last) : last);
  if (parameter && !isPlural(last) && parameter !== last && parameter !== `${last}_id`) things.push('by', parameter);

  const actions: Record<string, string> = {
    get: !parameter && isPlural(last) ? 'list' : 'get', post: 'create', put: 'update', patch: 'update', delete: 'delete',
  };
  return ['helios', actions[verb] ?? verb, ...things].join('_');
}

/**
 * Convert OpenAPI schema to Zod schema
 */
export function schemaToZod(schema: OpenApiSchema | undefined, components?: Record<string, OpenApiSchema>): z.ZodTypeAny {
  if (!schema) {
    return z.unknown();
  }

  // Handle $ref
  if (schema.$ref) {
    const refName = schema.$ref.split('/').pop();
    if (refName && components && components[refName]) {
      return schemaToZod(components[refName], components);
    }
    return z.unknown();
  }

  switch (schema.type) {
    case 'string':
      let stringSchema = z.string();
      if (schema.format === 'uuid') {
        stringSchema = stringSchema.uuid();
      } else if (schema.format === 'email') {
        stringSchema = stringSchema.email();
      } else if (schema.format === 'uri') {
        stringSchema = stringSchema.url();
      }
      if (schema.minLength !== undefined) {
        stringSchema = stringSchema.min(schema.minLength);
      }
      if (schema.maxLength !== undefined) {
        stringSchema = stringSchema.max(schema.maxLength);
      }
      if (schema.enum) {
        return z.enum(schema.enum as [string, ...string[]]);
      }
      return stringSchema;

    case 'integer':
    case 'number':
      let numberSchema = z.number();
      if (schema.type === 'integer') {
        numberSchema = numberSchema.int();
      }
      if (schema.minimum !== undefined) {
        numberSchema = numberSchema.min(schema.minimum);
      }
      if (schema.maximum !== undefined) {
        numberSchema = numberSchema.max(schema.maximum);
      }
      return numberSchema;

    case 'boolean':
      return z.boolean();

    case 'array':
      if (schema.items) {
        return z.array(schemaToZod(schema.items, components));
      }
      return z.array(z.unknown());

    case 'object':
      if (schema.properties) {
        const shape: Record<string, z.ZodTypeAny> = {};
        const requiredFields = schema.required || [];

        for (const [key, propSchema] of Object.entries(schema.properties)) {
          const propZod = schemaToZod(propSchema, components);
          shape[key] = requiredFields.includes(key) ? propZod : propZod.optional();
        }
        return z.object(shape);
      }
      return z.record(z.string(), z.unknown());

    default:
      return z.unknown();
  }
}

/**
 * Build input schema for a tool from OpenAPI operation
 */
export function buildToolInputSchema(
  operation: OpenApiOperation,
  pathParams: string[],
  components?: Record<string, OpenApiSchema>
): z.ZodTypeAny {
  const shape: Record<string, z.ZodTypeAny> = {};

  // Add path parameters
  for (const param of pathParams) {
    shape[param] = z.string().describe(`Path parameter: ${param}`);
  }

  // Add query/header parameters
  if (operation.parameters) {
    for (const param of operation.parameters) {
      if (param.in === 'query' || param.in === 'header') {
        const paramSchema = schemaToZod(param.schema, components);
        shape[param.name] = param.required
          ? paramSchema.describe(param.description || param.name)
          : paramSchema.optional().describe(param.description || param.name);
      }
    }
  }

  // Add request body properties
  if (operation.requestBody?.content?.['application/json']?.schema) {
    const bodySchema = operation.requestBody.content['application/json'].schema;
    if (bodySchema.properties) {
      const requiredFields = bodySchema.required || [];
      for (const [key, propSchema] of Object.entries(bodySchema.properties)) {
        const propZod = schemaToZod(propSchema, components);
        shape[key] = requiredFields.includes(key) ? propZod : propZod.optional();
      }
    }
  }

  return Object.keys(shape).length > 0 ? z.object(shape) : z.object({});
}

/**
 * Extract path parameters from URL pattern
 * e.g., /api/v1/users/{id}/groups/{groupId} -> ['id', 'groupId']
 */
export function extractPathParams(path: string): string[] {
  const matches = path.match(/\{([^}]+)\}/g);
  if (!matches) return [];
  return matches.map(m => m.slice(1, -1));
}

/** Runs one API request on behalf of the person using the tool. */
export type ApiCaller = (method: string, path: string, body?: unknown) => Promise<{ status: number; body: unknown }>;

/**
 * The address a documented path is served at. Route files document some paths
 * in full (`/api/v1/...`) and some relative to the versioned server
 * (`/organization/...`).
 */
export function servedPath(path: string): string {
  return path.startsWith('/api/') ? path : `/api/v1${path.startsWith('/') ? '' : '/'}${path}`;
}

/**
 * Not offered as tools: setup, tracking pixels, the public images (served
 * outside the API), sign-in and password setup, deleted people, and MCP itself (a
 * tool may not call MCP).
 */
const excludeTags = new Set(['Setup', 'Tracking', 'Asset Proxy', 'Authentication', 'MCP', 'Deleted people']);
const excludePaths = new Set(['/health', '/api/v1/setup/organization']);

function isToolPath(path: string): boolean {
  if (excludePaths.has(path)) return false;
  const served = servedPath(path);
  return !/^\/api\/v1\/(mcp|auth)(\/|$)/.test(served);
}

/** An operation of the document that is offered as a tool. */
export interface ToolOperation {
  name: string;
  method: 'get' | 'post' | 'put' | 'patch' | 'delete';
  /** The address as documented; servedPath() is where it is served. */
  path: string;
  operation: OpenApiOperation;
}

/** Every operation offered as a tool, with its name. The listing and the calls both come from here. */
export function toolOperations(spec: OpenApiSpec): ToolOperation[] {
  const methods = ['get', 'post', 'put', 'patch', 'delete'] as const;
  return Object.entries(spec.paths).filter(([path]) => isToolPath(path)).flatMap(([path, item]) =>
    methods.flatMap((method) => {
      const operation = item[method];
      if (!operation || operation.tags?.some((tag) => excludeTags.has(tag))) return [];
      return [{ name: pathToToolName(method, path, operation.operationId), method, path, operation }];
    }));
}

/**
 * What is wrong with the names of a document's tools: a name two operations
 * share, one an MCP client may refuse, and two that differ only by a number.
 * The build, scripts/check-api-document.mjs and the tests stop on any of them.
 */
export function toolNameProblems(spec: OpenApiSpec): string[] {
  const problems: string[] = [];
  const seen = new Map<string, ToolOperation>();
  const about = (tool: ToolOperation): string => `${tool.method.toUpperCase()} ${tool.path} (${tool.name})`;
  for (const tool of toolOperations(spec)) {
    if (!/^[a-z][a-z0-9_]*$/.test(tool.name)) problems.push(`${about(tool)}: a tool name is lower case letters, digits and underscores.`);
    if (tool.name.length > TOOL_NAME_LIMIT) problems.push(`${about(tool)}: a tool name has at most ${TOOL_NAME_LIMIT} characters, this one ${tool.name.length}.`);
    const withoutNumbers = tool.name.replace(/_?\d+/g, '');
    const other = seen.get(withoutNumbers);
    if (other) problems.push(`${about(other)} and ${about(tool)} need names that tell them apart. Give one an operationId.`);
    else seen.set(withoutNumbers, tool);
  }
  return problems;
}

function toolDescription({ method, path, operation }: ToolOperation): string {
  const text = [operation.summary, operation.description === operation.summary ? undefined : operation.description];
  return text.filter(Boolean).join('\n\n') || `${method.toUpperCase()} ${path}`;
}

/**
 * True when another documented operation is served at `address` (no query):
 * `GET /groups/details` is not the group with the id "details".
 */
function isAnotherOperation(tool: ToolOperation, address: string, all: ToolOperation[]): boolean {
  const parts = address.toLowerCase().split('/');
  const own = servedPath(tool.path).split('/');
  return all.some((other) => {
    if (other === tool || other.method !== tool.method) return false;
    const theirs = servedPath(other.path).split('/');
    return theirs.length === parts.length
      && theirs.every((part, i) => part.startsWith('{') || part.toLowerCase() === parts[i])
      && theirs.some((part, i) => !part.startsWith('{') && own[i].startsWith('{'));
  });
}

/**
 * Convert OpenAPI spec to MCP tool definitions
 *
 * @param spec - The OpenAPI specification object
 * @param callApi - Runs one API request as the caller (lib/in-process-request.ts)
 * @returns Array of MCP tool definitions
 */
export function openApiToMcpTools(
  spec: OpenApiSpec,
  callApi: ApiCaller
): McpToolDefinition[] {
  const all = toolOperations(spec);

  return all.map((tool) => {
    const { name: toolName, method, path, operation } = tool;
    const pathParams = extractPathParams(path);
    const description = toolDescription(tool) + (operation.tags?.length ? `\n\nTags: ${operation.tags.join(', ')}` : '');
    return {
        name: toolName,
        description,
        get inputSchema() { return buildToolInputSchema(operation, pathParams, spec.components?.schemas); },
        handler: async (input: unknown) => {
          const params = (input ?? {}) as Record<string, unknown>;
          // Not the name of an input: JavaScript gives it a meaning of its own.
          if (Object.hasOwn(params, '__proto__')) throw new ToolCallError(`${toolName} does not take __proto__.`);

          // An argument the tool does not have is refused. Left out unseen, an
          // old or misspelt filter would answer with everything. A tool with a
          // body passes the rest on in it, and the route says what it refuses.
          const takesBody = !!operation.requestBody && ['post', 'put', 'patch'].includes(method);
          if (!takesBody) {
            const known = [...pathParams, ...(operation.parameters ?? []).filter((p) => p.in === 'query').map((p) => p.name)];
            const unknown = Object.keys(params).filter((name) => params[name] !== undefined && !known.includes(name));
            if (unknown.length > 0) {
              throw new ToolCallError(
                `${toolName} does not take ${unknown.join(', ')}. ${known.length > 0 ? `It takes ${known.join(', ')}.` : 'It takes no arguments.'}`,
              );
            }
          }

          // Build URL with path parameters
          let url = servedPath(path);
          for (const param of pathParams) {
            const value = params[param];
            if (value === undefined || value === null || value === '') {
              throw new ToolCallError(`Missing required path parameter: ${param}`);
            }
            // A list or an object would become an address nobody wrote.
            if (typeof value !== 'string' && typeof value !== 'number') throw new ToolCallError(`${param} must be text or a number`);
            if (value === '.' || value === '..') throw new ToolCallError(`${param} cannot be ${value}`);
            url = url.replace(`{${param}}`, encodeURIComponent(String(value)));
          }
          if (pathParams.length > 0 && isAnotherOperation(tool, url, all)) {
            throw new ToolCallError(`${toolName} cannot be used with ${pathParams.map((param) => `${param} ${String(params[param])}`).join(', ')}: that is the address of another operation.`);
          }

          // What the listing calls required is required here too.
          const schema = takesBody ? operation.requestBody?.content?.['application/json']?.schema : undefined;
          const required = [
            ...(operation.parameters ?? []).filter((p) => p.in === 'query' && p.required).map((p) => p.name),
            ...(schema?.properties ? schema.required ?? [] : []),
          ].filter((name) => params[name] === undefined);
          if (required.length > 0) throw new ToolCallError(`Missing required input: ${required.join(', ')}`);

          // Build query string
          const queryParams = new URLSearchParams();
          if (operation.parameters) {
            for (const param of operation.parameters) {
              if (param.in === 'query' && params[param.name] !== undefined) {
                queryParams.set(param.name, String(params[param.name]));
              }
            }
          }
          if (queryParams.toString()) {
            url += `?${queryParams.toString()}`;
          }

          // Build request body
          let body: Record<string, unknown> | undefined;
          if (takesBody) {
            const bodyData: Record<string, unknown> = {};
            // Exclude path and query params from body
            const excludeKeys = new Set([
              ...pathParams,
              ...(operation.parameters?.filter(p => p.in === 'query').map(p => p.name) || [])
            ]);
            for (const [key, value] of Object.entries(params)) {
              if (!excludeKeys.has(key)) {
                bodyData[key] = value;
              }
            }
            if (Object.keys(bodyData).length > 0) {
              body = bodyData;
            }
          }

          // Run it as the caller, in this process.
          const response = await callApi(method, url, body);
          const result = response.body as { error?: string | { message?: string }; message?: string; [key: string]: unknown };

          if (response.status >= 400) {
            const error = result?.error;
            const message = typeof error === 'string' ? error : error?.message || result?.message;
            throw new ToolCallError(message || `API error: ${response.status}`, response.status);
          }

          return result;
        },
    };
  });
}

/**
 * Get tool definitions metadata without handlers (for listing available tools)
 */
export function getToolDefinitions(spec: OpenApiSpec): Array<{
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}> {
  return toolOperations(spec).map((tool) => ({
    name: tool.name,
    description: toolDescription(tool),
    inputSchema: JSON.parse(JSON.stringify(
      buildToolInputSchema(tool.operation, extractPathParams(tool.path), spec.components?.schemas)._def || {},
    )),
  }));
}

export default {
  openApiToMcpTools,
  getToolDefinitions,
  pathToToolName,
  schemaToZod,
  buildToolInputSchema,
  extractPathParams,
};

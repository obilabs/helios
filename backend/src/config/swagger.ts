/**
 * The API document: /api/v1/docs, /api/v1/openapi.json and the assistant tools
 * (routes/mcp.routes.ts) all come from it. Its text is here and in the
 * `@openapi` comments of the route files.
 *
 *   from source (npm run dev, tests)  made from the comments at start-up, so an
 *                                     edit shows as soon as the server restarts
 *   built (npm run build, the image)  read from dist/openapi.json, which the
 *                                     build made the same way
 *
 * The build needs the file because the compiled code has no comments and the
 * image has no source. Both find their files from this one, never from the
 * working directory.
 *
 * A document that cannot be made stops the build, or the server from source.
 * A build without a usable file still starts, since nothing else needs it:
 * `swaggerSpec` is null, the log says so, and these routes answer 503
 * (middleware/require-api-document.ts).
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type swaggerJsdoc from 'swagger-jsdoc';
import { buildApiDocument, readApiDocument, type ApiDocument } from '../lib/api-document.js';

const options: { definition: swaggerJsdoc.OAS3Definition } = {
  definition: {
    openapi: '3.0.0',
    info: {
      title: 'Helios API Gateway',
      version: '1.0.0',
      description: `
# Helios API Gateway

Helios provides two types of APIs:

## 1. Helios-Specific Endpoints
Portal management, authentication, settings, and organization features.
These are documented below with full request/response schemas.

## 2. Transparent Proxy to Cloud Platforms
Access Google Workspace and Microsoft 365 APIs through Helios with full audit trail.

### Google Workspace Proxy

Any request to \`/api/v1/google/*\` is proxied to Google Workspace APIs:

**Example:**
\`\`\`bash
# Instead of calling Google directly:
POST https://admin.googleapis.com/admin/directory/v1/users

# Call through Helios:
POST https://helios.example.com/api/v1/google/admin/directory/v1/users
\`\`\`

**Benefits:**
- ✅ Full audit trail with actor attribution
- ✅ Automatic sync to Helios database
- ✅ Same request/response format as Google
- ✅ Works with ANY Google Workspace API endpoint

**Access:** administrators only. A signed-in person must be an administrator; an API key must
carry the \`admin\` permission (or, with API Relay enforcement on, stay within the relay rules
and its own permissions). Other callers receive 403.

**Full API Reference:** [Google Workspace Admin SDK](https://developers.google.com/admin-sdk/directory/reference/rest)

### Microsoft 365 Proxy

\`/api/v1/microsoft/graph/*\` → Microsoft Graph API

---

## Authentication

All API requests require authentication using one of these methods:

### 1. Session cookie
Sign in on the Helios web page (or \`POST /api/auth/sign-in/email\`). The browser keeps the
\`helios.session_token\` cookie. State-changing requests made with the cookie also send the
\`X-CSRF-Token\` header, equal to the \`helios_csrf\` cookie.

### 2. Service API Key
For automation (Terraform, Ansible, CI/CD):
- Create in Settings > API Keys
- Type: Service
- Send as \`X-API-Key: helios_service_<random>\`

### 3. Vendor API Key
For MSP/partner access with human attribution:
- Create in Settings > API Keys
- Type: Vendor
- Requires headers: \`X-Actor-Name\`, \`X-Actor-Email\`
- Send as \`X-API-Key: helios_vendor_<random>\`

---

## Rate Limits

- Default: 2000 requests per 15 minutes per IP address (\`RATE_LIMIT_MAX_REQUESTS\`, \`RATE_LIMIT_WINDOW_MS\`)
- Google/Microsoft rate limits still apply to proxied requests

---

## Support

- Questions: https://github.com/obilabs/helios/discussions
- Bugs: https://github.com/obilabs/helios/issues
- Source and documentation: https://github.com/obilabs/helios
      `,
      contact: {
        name: 'Helios on GitHub',
        url: 'https://github.com/obilabs/helios/discussions'
      },
      license: {
        name: 'AGPL-3.0-only',
        url: 'https://github.com/obilabs/helios/blob/main/LICENSE'
      }
    },
    servers: [
      {
        url: 'http://localhost:3001/api/v1',
        description: 'Development server (versioned API)'
      },
      {
        url: 'http://localhost:80/api/v1',
        description: 'Development server (via nginx proxy)'
      },
      {
        url: 'https://{domain}/api/v1',
        description: 'Production server',
        variables: {
          domain: {
            default: 'helios.example.com',
            description: 'Your Helios instance domain'
          }
        }
      }
    ],
    tags: [
      {
        name: 'Authentication',
        description: 'Login, token refresh, and session management'
      },
      {
        name: 'Organization',
        description: 'Organization setup, users, groups, and settings'
      },
      {
        name: 'Google Workspace',
        description: 'Google Workspace module configuration and sync'
      },
      {
        name: 'API Keys',
        description: 'Manage service and vendor API keys'
      },
      {
        name: 'Google Workspace Proxy',
        description: 'Transparent proxy to Google Workspace APIs with audit trail',
        externalDocs: {
          description: 'Google Workspace Admin SDK Documentation',
          url: 'https://developers.google.com/admin-sdk/directory/reference/rest'
        }
      },
      {
        name: 'Labels & Customization',
        description: 'Customize entity labels (Users, Groups, etc.)'
      },
      {
        name: 'Signatures',
        description: 'Email signature templates, assignments, and campaigns'
      }
    ],
    components: {
      securitySchemes: {
        SessionCookie: {
          type: 'apiKey',
          in: 'cookie',
          name: 'helios.session_token',
          description: 'Session cookie from signing in (POST /api/auth/sign-in/email). Behind https the cookie is named __Secure-helios.session_token.'
        },
        ServiceApiKey: {
          type: 'apiKey',
          in: 'header',
          name: 'X-API-Key',
          description: 'Service API key for automation: "X-API-Key: helios_service_..."'
        },
        VendorApiKey: {
          type: 'apiKey',
          in: 'header',
          name: 'X-API-Key',
          description: 'Vendor API key for MSP access: "X-API-Key: helios_vendor_..." (requires X-Actor-Name and X-Actor-Email headers)'
        }
      },
      schemas: {
        // The @obilabs/core reply shapes (backend/src/lib/api-reply.ts).
        Error: {
          type: 'object',
          required: ['error'],
          properties: {
            error: {
              type: 'object',
              required: ['code', 'message'],
              properties: {
                code: {
                  type: 'string',
                  example: 'invalid_request',
                  description: 'Stable snake_case code a client may branch on'
                },
                message: {
                  type: 'string',
                  example: 'limit must be a whole number from 1 to 500.',
                  description: 'Human-readable message'
                },
                details: {
                  description: 'Optional structured detail (plain JSON)'
                }
              }
            }
          },
          description: 'Every error reply. The request id is in the X-Request-ID header.'
        },
        SuccessResponse: {
          type: 'object',
          required: ['data'],
          properties: {
            data: {
              description: 'Response payload'
            }
          }
        },
        ListResponse: {
          type: 'object',
          required: ['data', 'next_cursor'],
          properties: {
            data: {
              type: 'array',
              items: {},
              description: 'One page of rows'
            },
            next_cursor: {
              type: 'string',
              nullable: true,
              description: 'Pass as `cursor` for the next page; null on the last page. Lists take `limit` (1-500).'
            }
          }
        },
        PlatformLicense: {
          type: 'object',
          description: 'A licence Google Workspace or Microsoft 365 reports for the tenant. Filled by sync only.',
          properties: {
            id: { type: 'string' },
            source: { type: 'string', enum: ['google_workspace', 'microsoft_365'] },
            external_id: { type: 'string', description: "The vendor's product ID (Microsoft skuId; Google productId/skuId)" },
            name: { type: 'string' },
            sku_code: { type: 'string', nullable: true, description: 'Microsoft skuPartNumber' },
            seat_unit: { type: 'string', default: 'seat' },
            seat_count: { type: 'integer', nullable: true, description: 'Null when the vendor does not report it' },
            seats_assigned: { type: 'integer', nullable: true },
            seats_available: { type: 'integer', nullable: true },
            seat_count_reported_on: { type: 'string', format: 'date', nullable: true, description: "The day seat_count is for, when the vendor reports it for a past day (Google's usage report); null for Microsoft 365" },
            last_synced_at: { type: 'string', format: 'date-time', description: 'When the sync last wrote it' },
            features: { type: 'array', items: { type: 'string' } }
          }
        },
        PaginationParams: {
          type: 'object',
          properties: {
            limit: {
              type: 'integer',
              default: 50,
              minimum: 1,
              maximum: 100,
              description: 'Maximum items to return'
            },
            offset: {
              type: 'integer',
              default: 0,
              minimum: 0,
              description: 'Number of items to skip'
            },
            search: {
              type: 'string',
              description: 'Search term to filter results'
            }
          }
        },
        // User entity
        User: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
            email: { type: 'string', format: 'email' },
            firstName: { type: 'string' },
            lastName: { type: 'string' },
            displayName: { type: 'string' },
            job_title_name: { type: 'string' },
            department: { type: 'string' },
            department_id: { type: 'string', format: 'uuid' },
            role: {
              type: 'string',
              enum: ['admin', 'manager', 'user'],
              description: 'User role within the organization'
            },
            status: {
              type: 'string',
              enum: ['active', 'inactive', 'suspended', 'pending'],
              description: 'User account status'
            },
            photo_url: { type: 'string', format: 'uri' },
            phone: { type: 'string' },
            location: { type: 'string' },
            reports_to_id: { type: 'string', format: 'uuid' },
            last_sign_in_at: { type: 'string', format: 'date-time' },
            createdAt: { type: 'string', format: 'date-time' },
            updatedAt: { type: 'string', format: 'date-time' }
          }
        },
        UserInput: {
          type: 'object',
          required: ['email', 'firstName', 'lastName'],
          properties: {
            email: { type: 'string', format: 'email' },
            firstName: { type: 'string', minLength: 1 },
            lastName: { type: 'string', minLength: 1 },
            job_title_name: { type: 'string' },
            department: { type: 'string' },
            department_id: { type: 'string', format: 'uuid' },
            role: { type: 'string', enum: ['admin', 'manager', 'user'] },
            phone: { type: 'string' },
            location: { type: 'string' },
            reports_to_id: { type: 'string', format: 'uuid' }
          }
        },
        // Group/Access Group entity
        Group: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
            name: { type: 'string' },
            description: { type: 'string' },
            email: { type: 'string', format: 'email' },
            type: {
              type: 'string',
              enum: ['static', 'dynamic'],
              description: 'Static groups have manual membership, dynamic groups auto-populate based on rules'
            },
            memberCount: { type: 'integer' },
            isActive: { type: 'boolean' },
            createdAt: { type: 'string', format: 'date-time' },
            updatedAt: { type: 'string', format: 'date-time' }
          }
        },
        GroupInput: {
          type: 'object',
          required: ['name'],
          properties: {
            name: { type: 'string', minLength: 1 },
            description: { type: 'string' },
            email: { type: 'string', format: 'email' },
            type: { type: 'string', enum: ['static', 'dynamic'] }
          }
        },
        // Department entity (core's department item, lib/core-items.ts)
        Department: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
            parent_id: { type: 'string', format: 'uuid', nullable: true },
            name: { type: 'string' },
            code: { type: 'string', nullable: true },
            description: { type: 'string', nullable: true },
            head_id: { type: 'string', format: 'uuid', nullable: true },
            head_name: { type: 'string', nullable: true },
            cost_center_id: { type: 'string', format: 'uuid', nullable: true },
            cost_center_name: { type: 'string', nullable: true },
            is_active: { type: 'boolean' },
            created_at: { type: 'string', format: 'date-time' },
            updated_at: { type: 'string', format: 'date-time' }
          }
        },
        // Organization entity
        Organization: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
            name: { type: 'string' },
            domain: { type: 'string' },
            logoUrl: { type: 'string', format: 'uri' },
            settings: { type: 'object' },
            createdAt: { type: 'string', format: 'date-time' },
            updatedAt: { type: 'string', format: 'date-time' }
          }
        },
        // Dashboard stats
        DashboardStats: {
          type: 'object',
          properties: {
            totalUsers: { type: 'integer' },
            activeUsers: { type: 'integer' },
            totalGroups: { type: 'integer' },
            totalDepartments: { type: 'integer' },
            pendingActions: { type: 'integer' },
            recentActivity: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  action: { type: 'string' },
                  actor: { type: 'string' },
                  target: { type: 'string' },
                  timestamp: { type: 'string', format: 'date-time' }
                }
              }
            }
          }
        },
        // Auth types
        LoginRequest: {
          type: 'object',
          required: ['email', 'password'],
          properties: {
            email: { type: 'string', format: 'email' },
            password: { type: 'string', minLength: 8 }
          }
        },
        LoginResponse: {
          type: 'object',
          properties: {
            token: { type: 'string', description: 'JWT access token' },
            refreshToken: { type: 'string', description: 'Refresh token for obtaining new access tokens' },
            user: { $ref: '#/components/schemas/User' },
            expiresIn: { type: 'integer', description: 'Token expiry time in seconds' }
          }
        },
        // Signature entities
        SignatureTemplate: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
            organization_id: { type: 'string', format: 'uuid' },
            name: { type: 'string' },
            description: { type: 'string' },
            html_content: { type: 'string', description: 'HTML content with merge fields' },
            mobile_html_content: { type: 'string', description: 'Mobile-optimized HTML' },
            plain_text_content: { type: 'string', description: 'Plain text fallback' },
            thumbnail_url: { type: 'string', format: 'uri' },
            category: { type: 'string' },
            variables_used: {
              type: 'array',
              items: { type: 'string' },
              description: 'List of merge fields used in template'
            },
            is_active: { type: 'boolean' },
            is_default: { type: 'boolean' },
            assignment_count: { type: 'integer', description: 'Number of active assignments' },
            usage_count: { type: 'integer', description: 'Number of users with this signature' },
            created_by: { type: 'string', format: 'uuid' },
            created_by_email: { type: 'string', format: 'email' },
            created_by_name: { type: 'string' },
            created_at: { type: 'string', format: 'date-time' },
            updated_at: { type: 'string', format: 'date-time' }
          }
        },
        SignatureAssignment: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
            organization_id: { type: 'string', format: 'uuid' },
            template_id: { type: 'string', format: 'uuid' },
            template_name: { type: 'string' },
            template_type: { type: 'string' },
            target_type: {
              type: 'string',
              enum: ['organization', 'user', 'department', 'google_group', 'org_unit', 'microsoft_group'],
              description: 'Type of target for this assignment'
            },
            target_display: { type: 'string', description: 'Human-readable target name' },
            target_user_id: { type: 'string', format: 'uuid' },
            target_department_id: { type: 'string', format: 'uuid' },
            target_group_email: { type: 'string' },
            target_org_unit_path: { type: 'string' },
            priority: {
              type: 'integer',
              description: 'Priority level (lower = higher priority)'
            },
            is_active: { type: 'boolean' },
            activation_date: { type: 'string', format: 'date-time' },
            expiration_date: { type: 'string', format: 'date-time' },
            created_at: { type: 'string', format: 'date-time' }
          }
        },
        SignatureCampaign: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
            organization_id: { type: 'string', format: 'uuid' },
            template_id: { type: 'string', format: 'uuid' },
            template_name: { type: 'string' },
            template_category: { type: 'string' },
            campaign_name: { type: 'string' },
            campaign_description: { type: 'string' },
            target_type: {
              type: 'string',
              enum: ['organization', 'user', 'department', 'google_group', 'org_unit', 'microsoft_group']
            },
            start_date: { type: 'string', format: 'date-time' },
            end_date: { type: 'string', format: 'date-time' },
            timezone: { type: 'string', default: 'UTC' },
            status: {
              type: 'string',
              enum: ['draft', 'scheduled', 'active', 'completed', 'cancelled'],
              description: 'Current campaign status'
            },
            revert_to_previous: {
              type: 'boolean',
              description: 'Whether to restore previous signatures when campaign ends'
            },
            requires_approval: { type: 'boolean' },
            created_by: { type: 'string', format: 'uuid' },
            created_by_email: { type: 'string', format: 'email' },
            created_by_name: { type: 'string' },
            created_at: { type: 'string', format: 'date-time' },
            updated_at: { type: 'string', format: 'date-time' }
          }
        },
        Pagination: {
          type: 'object',
          properties: {
            page: { type: 'integer', description: 'Current page number' },
            per_page: { type: 'integer', description: 'Items per page' },
            total: { type: 'integer', description: 'Total number of items' },
            total_pages: { type: 'integer', description: 'Total number of pages' }
          }
        }
      },
      responses: {
        Unauthorized: {
          description: 'Authentication required or invalid credentials',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/Error' },
              example: {
                error: { code: 'unauthorized', message: 'Sign in to continue.' }
              }
            }
          }
        },
        Forbidden: {
          description: 'Access denied - insufficient permissions',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/Error' },
              example: {
                error: { code: 'forbidden', message: "The 'people:write' permission is required." }
              }
            }
          }
        },
        NotFound: {
          description: 'Resource not found',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/Error' },
              example: {
                error: { code: 'not_found', message: 'Not found.' }
              }
            }
          }
        },
        ValidationError: {
          description: 'Validation failed',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/Error' },
              example: {
                error: { code: 'invalid_request', message: 'email is not a valid address.' }
              }
            }
          }
        },
        InternalError: {
          description: 'Internal server error',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/Error' },
              example: {
                error: { code: 'internal_error', message: 'Something went wrong.' }
              }
            }
          }
        }
      }
    },
    security: [
      { SessionCookie: [] },
      { ServiceApiKey: [] },
      { VendorApiKey: [] }
    ]
  }
};

const thisFile = fileURLToPath(import.meta.url);
const appDir = path.resolve(path.dirname(thisFile), '..', '..');

/** Where a build keeps the document. */
export const API_DOCUMENT_FILE = path.join(appDir, 'dist', 'openapi.json');

function loadApiDocument(): ApiDocument | null {
  if (thisFile.endsWith('.ts')) return buildApiDocument(options.definition, path.join(appDir, 'src'));
  try {
    return readApiDocument(API_DOCUMENT_FILE);
  } catch (error) {
    console.error(`The API reference and the assistant tools are not available: ${(error as Error).message}`);
    return null;
  }
}

export const swaggerSpec = loadApiDocument();

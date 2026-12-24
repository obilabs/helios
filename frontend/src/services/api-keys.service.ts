/**
 * API Keys Service
 *
 * The API key routes serve @obilabs/core's key items (api_keys.list / get /
 * create / update / revoke): `{ data }`, and lists `{ data, next_cursor }`.
 * Helios's own fields (status, relay patterns, configuration,
 * and names Helios no longer has) are on `/details`; this joins them by id
 * into the shape the screens use.
 */

import type { ApiKey as CoreApiKey, ApiKeyCreated } from '@obilabs/core';
import { api, apiAll } from '../config/api';

const BASE = '/api/v1/organization/api-keys';

export type ApiKeyStatus = 'active' | 'expired' | 'revoked' | 'expiring_soon';

export interface ApiKey {
  id: string;
  name: string;
  description?: string;
  type: 'service' | 'vendor';
  keyPrefix: string;
  /** Helios permission names and relay patterns the key may use. */
  permissions: string[];
  /** Stored names Helios no longer has: the key is refused until re-created. */
  outdatedPermissions: string[];
  /** Stored configuration fields Helios does not read: refused in the same way. */
  outdatedConfiguration: string[];
  status: ApiKeyStatus;
  createdAt: string;
  expiresAt?: string;
  lastUsedAt?: string;
  vendorConfig?: Record<string, unknown>;
  serviceConfig?: Record<string, unknown>;
}

export interface CreateApiKeyRequest {
  name: string;
  description?: string;
  key_type: 'service' | 'vendor';
  /** Helios permission names. */
  scopes: string[];
  /** Days until it expires; none for a key that does not expire. */
  expires_in_days?: number | null;
  /** Stored as given (the wizard's service fields). */
  service_config?: Record<string, unknown>;
  /** Stored as given (the wizard's vendor fields). */
  vendor_config?: Record<string, unknown>;
  allowed_ips?: string[];
  rate_limit_config?: {
    requests_per_minute: number;
    requests_per_hour: number;
  };
}

export interface CreateApiKeyResponse {
  key: string; // Full key - only shown once!
  id: string;
  name: string;
  type: 'service' | 'vendor';
  keyPrefix: string;
  createdAt: string;
  expiresAt: string | null;
}

export interface ApiKeyUsageLog {
  id: string;
  timestamp: string;
  ip_address?: string | null;
  user_agent?: string | null;
  request_duration?: number | null;
  http_method?: string | null;
  http_path?: string | null;
  http_status?: number | null;
}

interface ApiKeyDetails {
  id: string;
  status: ApiKeyStatus;
  outdated_permissions: string[];
  outdated_configuration: string[];
  relay_patterns: string[];
  vendor_config: ApiKey['vendorConfig'] | null;
  service_config: ApiKey['serviceConfig'] | null;
}

/** Helios's name for a stored key type. */
function heliosType(keyType: CoreApiKey['key_type']): ApiKey['type'] {
  return keyType === 'vendor' ? 'vendor' : 'service';
}

function toApiKey(k: CoreApiKey, d: ApiKeyDetails | undefined): ApiKey {
  return {
    id: k.id,
    name: k.name,
    description: k.description ?? undefined,
    type: heliosType(k.key_type),
    keyPrefix: k.key_prefix,
    permissions: [...k.scopes, ...(d?.relay_patterns ?? [])],
    outdatedPermissions: d?.outdated_permissions ?? [],
    outdatedConfiguration: d?.outdated_configuration ?? [],
    status: d?.status ?? (k.revoked_at ? 'revoked' : 'active'),
    createdAt: k.created_at,
    expiresAt: k.expires_at ?? undefined,
    lastUsedAt: k.last_used_at ?? undefined,
    vendorConfig: d?.vendor_config ?? undefined,
    serviceConfig: d?.service_config ?? undefined,
  };
}

function toCreated(k: ApiKeyCreated): CreateApiKeyResponse {
  return {
    key: k.key,
    id: k.id,
    name: k.name,
    type: heliosType(k.key_type),
    keyPrefix: k.key_prefix,
    createdAt: k.created_at,
    expiresAt: k.expires_at,
  };
}

class ApiKeysService {
  /** Create a key; the full key is in the reply once. */
  async createApiKey(data: CreateApiKeyRequest): Promise<CreateApiKeyResponse> {
    return toCreated(await api<ApiKeyCreated>(BASE, { method: 'POST', json: data }));
  }

  /** Every key (all pages), with Helios's fields. */
  async listApiKeys(filters?: { status?: string; key_type?: string }): Promise<ApiKey[]> {
    const params = new URLSearchParams({ limit: '500' });
    if (filters?.status) params.append('status', filters.status);
    if (filters?.key_type) params.append('key_type', filters.key_type);
    const [keys, details] = await Promise.all([
      apiAll<CoreApiKey>(`${BASE}?${params.toString()}`),
      api<ApiKeyDetails[]>(`${BASE}/details`),
    ]);
    const byId = new Map((details ?? []).map((d) => [d.id, d]));
    return keys.map((k) => toApiKey(k, byId.get(k.id)));
  }

  /** One key, with Helios's fields. */
  async getApiKey(id: string): Promise<ApiKey> {
    const [key, details] = await Promise.all([
      api<CoreApiKey>(`${BASE}/${id}`),
      api<ApiKeyDetails[]>(`${BASE}/details`),
    ]);
    return toApiKey(key, (details ?? []).find((d) => d.id === id));
  }

  /** Change what a key may use. */
  async updateApiKey(id: string, updates: Partial<Pick<CreateApiKeyRequest, 'scopes'>>): Promise<void> {
    await api(`${BASE}/${id}`, { method: 'PATCH', json: updates });
  }

  /** Revoke a key (it stays listed, revoked). */
  async revokeApiKey(id: string): Promise<void> {
    await api(`${BASE}/${id}`, { method: 'DELETE' });
  }

  /** Revoke a key and issue a new one with the same settings. */
  async renewApiKey(id: string, expiresInDays?: number): Promise<CreateApiKeyResponse> {
    return toCreated(await api<ApiKeyCreated>(`${BASE}/${id}/renew`, { method: 'POST', json: { expires_in_days: expiresInDays } }));
  }

  /** A key's requests, newest first (all pages). */
  async getApiKeyUsage(id: string): Promise<ApiKeyUsageLog[]> {
    return apiAll<ApiKeyUsageLog>(`${BASE}/${id}/usage?limit=500`);
  }
}

export const apiKeysService = new ApiKeysService();

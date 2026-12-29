/**
 * The AI Assistant settings, drawn. The saved configuration is read first: if
 * that read fails the form is not shown, because saving a blank form would
 * overwrite the real one. The usage figures are a helper read: their failure
 * is said, never shown as no usage. Models are a list, read in pages.
 */
import { describe, expect, it } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import { AISettings } from './AISettings';
import { fakeApi, ok, page, refuse, renderPage } from '../../test/renderPage';

const CONFIG = 'GET /api/v1/ai/config';
const USAGE = 'GET /api/v1/ai/usage';
const MODELS = 'GET /api/v1/ai/models';
const ENDPOINT = 'http://models.example.com/v1';

const READER = ['settings:read'];
const ADMIN = ['admin:full'];

const saved = {
  is_configured: true,
  is_enabled: true,
  primary_endpoint_url: ENDPOINT,
  primary_model: 'small-model',
  has_primary_api_key: false,
  has_fallback_api_key: false,
  max_tokens_per_request: 4096,
  temperature: 0.7,
  requests_per_minute_limit: 20,
  tokens_per_day_limit: 100000,
  mcp_enabled: false,
  ai_role: 'viewer',
};

const usage = { total_requests: 12, total_tokens: 3400, avg_latency_ms: 150, error_rate: 0, by_day: [], by_model: [] };

describe('AI Assistant settings', () => {
  it('an admin sees the saved configuration and the usage', async () => {
    fakeApi({ [CONFIG]: ok(saved), [USAGE]: ok(usage) });
    renderPage(<AISettings organizationId="org-1" />, { permissions: ADMIN });

    expect(await screen.findByDisplayValue(ENDPOINT)).toBeInTheDocument();
    expect(screen.getByDisplayValue('small-model')).toBeInTheDocument();
    expect(await screen.findByText('12')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('a configuration that could not be read shows the reason, not a blank form to save', async () => {
    fakeApi({ [CONFIG]: refuse(403, 'forbidden', 'You do not have permission to do this.'), [USAGE]: ok(usage) });
    renderPage(<AISettings organizationId="org-1" />, { permissions: READER });

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The AI configuration could not be loaded: You do not have permission to do this.');
    expect(screen.queryByRole('button', { name: /Save Configuration/ })).not.toBeInTheDocument();
  });

  it('usage that could not be read is said; the configuration still shows', async () => {
    fakeApi({ [CONFIG]: ok(saved), [USAGE]: refuse(500, 'internal_error', 'Failed to get usage stats') });
    renderPage(<AISettings organizationId="org-1" />, { permissions: READER });

    expect(await screen.findByRole('alert')).toHaveTextContent('The usage figures could not be loaded: Failed to get usage stats');
    expect(screen.getByDisplayValue(ENDPOINT)).toBeInTheDocument();
  });

  it('models are read in pages to the end and offered to pick', async () => {
    const api = fakeApi({
      [CONFIG]: ok(saved),
      [USAGE]: ok(usage),
      [MODELS]: (call) => (call.url.includes('cursor=')
        ? page([{ name: 'large-model', size: 2, size_formatted: '2 GB', estimated_tool_support: 'unknown' }])
        : page([{ name: 'small-model', size: 1, size_formatted: '1 GB', estimated_tool_support: 'likely' }], 'next')),
    });
    const { user } = renderPage(<AISettings organizationId="org-1" />, { permissions: ADMIN });

    await screen.findByDisplayValue(ENDPOINT);
    await user.click(screen.getByTitle('Discover available models from Ollama/vLLM'));
    expect(await screen.findByRole('option', { name: /large-model/ })).toBeInTheDocument();
    // The size, and whether the name is known to support tools.
    expect(screen.getByRole('option', { name: /small-model \(1 GB\).*Tools/ })).toBeInTheDocument();
    expect(api.calls.filter((c) => c.key === MODELS)).toHaveLength(2);
  });

  it('saves the form under the names the API takes', async () => {
    const api = fakeApi({ [CONFIG]: ok(saved), [USAGE]: ok(usage), 'PUT /api/v1/ai/config': ok({ updated: true }) });
    const { user } = renderPage(<AISettings organizationId="org-1" />, { permissions: ADMIN });

    await screen.findByDisplayValue(ENDPOINT);
    await user.click(screen.getByRole('button', { name: /Save Configuration/ }));
    expect(await screen.findByText('AI configuration saved successfully')).toBeInTheDocument();
    // The API's own test sends this same body (backend dashboard-ai-scenarios-names.test.ts).
    expect(api.calls.find((c) => c.method === 'PUT')?.body).toEqual({
      is_enabled: true, primary_endpoint_url: ENDPOINT, primary_model: 'small-model', max_tokens_per_request: 4096, temperature: 0.7,
      requests_per_minute_limit: 20, tokens_per_day_limit: 100000, mcp_enabled: false,
      mcp_tools: { help: true, users: true, groups: true, reports: true, commands: true },
      use_custom_prompt: false, custom_system_prompt: null, ai_role: 'viewer',
      fallback_endpoint_url: null, fallback_model: null, fallback_api_key: null, tool_call_model: null,
    });
  });

  it('a connection test sends the typed key and shows what answered', async () => {
    const api = fakeApi({
      [CONFIG]: ok(saved),
      [USAGE]: ok(usage),
      'POST /api/v1/ai/test-connection': ok({ success: true, message: 'Connection successful', model_info: { model: 'small-model', response_time: 87 } }),
    });
    const { user } = renderPage(<AISettings organizationId="org-1" />, { permissions: ADMIN });

    await screen.findByDisplayValue(ENDPOINT);
    await user.type(document.querySelector<HTMLInputElement>('input[type="password"]')!, 'typed');
    await user.click(screen.getAllByRole('button', { name: /Test Connection/ })[0]);
    expect(await screen.findByText('Connected to small-model (87ms)')).toBeInTheDocument();
    expect(api.calls.find((c) => c.method === 'POST')?.body).toEqual({ endpoint: ENDPOINT, api_key: 'typed', model: 'small-model' });
  });

  it('every saved choice is shown, a typed key is saved, and a tool test is told', async () => {
    const full = {
      ...saved, has_primary_api_key: true, fallback_endpoint_url: 'http://backup.example.com/v1', fallback_model: 'backup-model', has_fallback_api_key: true,
      tool_call_model: 'tool-model', max_tokens_per_request: 1111, requests_per_minute_limit: 22, tokens_per_day_limit: 33333, mcp_enabled: true,
      mcp_tools: { help: true, users: false, groups: true, reports: true, commands: true }, use_custom_prompt: true, custom_system_prompt: 'Be brief.', ai_role: 'operator',
    };
    const api = fakeApi({
      [CONFIG]: ok(full),
      [USAGE]: ok({ ...usage, error_rate: 0.25 }),
      'PUT /api/v1/ai/config': ok({ updated: true }),
      'POST /api/v1/ai/test-tools': ok({ supports_tools: false, test_result: 'no_tool_call', details: 'It answered in words.' }),
    });
    const { user } = renderPage(<AISettings organizationId="org-1" />, { permissions: ADMIN });

    await screen.findByDisplayValue(ENDPOINT);
    for (const figure of ['3,400', '150ms', '25.0%']) expect(await screen.findByText(figure)).toBeInTheDocument();
    const keys = document.querySelectorAll<HTMLInputElement>('input[type="password"]');
    expect(keys).toHaveLength(2);
    for (const key of keys) expect(key.placeholder).toMatch(/•|saved|configured|stored/i);
    await user.type(keys[0], 'one');
    await user.type(keys[1], 'two');
    await user.click(screen.getByRole('button', { name: /Test Tool/ }));
    expect(await screen.findByText('It answered in words.')).toBeInTheDocument();
    expect(screen.getByText(/^Try using/)).toBeInTheDocument();
    expect(api.calls.find((c) => c.key === 'POST /api/v1/ai/test-tools')?.body).toEqual({ endpoint: ENDPOINT, api_key: 'one', model: 'small-model' });
    await user.click(screen.getByRole('button', { name: /Save Configuration/ }));
    expect(await screen.findByText('AI configuration saved successfully')).toBeInTheDocument();
    const { is_configured: _c, has_primary_api_key: _p, has_fallback_api_key: _f, ...kept } = full;
    expect(api.calls.find((c) => c.method === 'PUT')?.body).toEqual({ ...kept, primary_api_key: 'one', fallback_api_key: 'two' });
  });

  it('a model that can call tools is said to', async () => {
    fakeApi({
      [CONFIG]: ok(saved),
      [USAGE]: ok(usage),
      'POST /api/v1/ai/test-tools': ok({ supports_tools: true, test_result: 'success', details: 'It called the tool.' }),
    });
    const { user } = renderPage(<AISettings organizationId="org-1" />, { permissions: ADMIN });

    await screen.findByDisplayValue(ENDPOINT);
    await user.click(screen.getByRole('button', { name: /Test Tool/ }));
    expect(await screen.findByText('Model supports tool/function calling')).toBeInTheDocument();
  });

  it('a model server that cannot be reached is said', async () => {
    fakeApi({
      [CONFIG]: ok(saved),
      [USAGE]: ok(usage),
      [MODELS]: refuse(502, 'upstream_unreachable', 'Helios could not reach http://models.example.com.'),
    });
    const { user } = renderPage(<AISettings organizationId="org-1" />, { permissions: ADMIN });

    await screen.findByDisplayValue(ENDPOINT);
    await user.click(screen.getByTitle('Discover available models from Ollama/vLLM'));
    expect(await screen.findByText('Helios could not reach http://models.example.com.')).toBeInTheDocument();
  });

  it('an address that is refused: the reason is shown where it was tried, and nothing is said to be saved', async () => {
    const reason = 'models.example.com resolves to an address that is not allowed. Enter the address of the model server itself.';
    const redirected = 'http://models.example.com answered with a redirect, and Helios does not follow redirects.';
    const refused = refuse(400, 'validation_failed', reason);
    fakeApi({
      [CONFIG]: ok(saved),
      [USAGE]: ok(usage),
      [MODELS]: refuse(502, 'upstream_unreachable', redirected),
      'PUT /api/v1/ai/config': refused,
      'POST /api/v1/ai/test-connection': refused,
      'POST /api/v1/ai/test-tools': ok({ supports_tools: false, test_result: 'error', details: 'The tool test said why.' }),
    });
    const { user } = renderPage(<AISettings organizationId="org-1" />, { permissions: ADMIN });

    await screen.findByDisplayValue(ENDPOINT);
    await user.click(screen.getAllByRole('button', { name: /Test Connection/ })[0]);
    expect(await screen.findAllByText(reason)).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: /Save Configuration/ }));
    await waitFor(() => expect(screen.getAllByText(reason)).toHaveLength(2));
    expect(screen.queryByText('AI configuration saved successfully')).not.toBeInTheDocument();
    await user.click(screen.getByTitle('Discover available models from Ollama/vLLM'));
    expect(await screen.findByText(redirected)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Test Tool/ }));
    expect(await screen.findByText('The tool test said why.')).toBeInTheDocument();
  });
});

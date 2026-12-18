/**
 * The AI Assistant settings, drawn. The saved configuration is read first: if
 * that read fails the form is not shown, because saving a blank form would
 * overwrite the real one. The usage figures are a helper read: their failure
 * is said, never shown as no usage. Models are a list, read in pages.
 */
import { describe, expect, it } from 'vitest';
import { screen } from '@testing-library/react';
import { AISettings } from './AISettings';
import { fakeApi, ok, page, refuse, renderPage } from '../../test/renderPage';

const CONFIG = 'GET /api/v1/ai/config';
const USAGE = 'GET /api/v1/ai/usage';
const MODELS = 'GET /api/v1/ai/models';
const ENDPOINT = 'http://models.example.com/v1';

const READER = ['settings:read'];
const ADMIN = ['admin:full'];

const saved = {
  isConfigured: true,
  isEnabled: true,
  primaryEndpointUrl: ENDPOINT,
  primaryModel: 'small-model',
  hasPrimaryApiKey: false,
  hasFallbackApiKey: false,
  maxTokensPerRequest: 4096,
  temperature: 0.7,
  requestsPerMinuteLimit: 20,
  tokensPerDayLimit: 100000,
  mcpEnabled: false,
  aiRole: 'viewer',
};

const usage = { totalRequests: 12, totalTokens: 3400, avgLatencyMs: 150, errorRate: 0, byDay: [], byModel: [] };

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
        ? page([{ name: 'large-model', size: 2, sizeFormatted: '2 GB', estimatedToolSupport: 'unknown' }])
        : page([{ name: 'small-model', size: 1, sizeFormatted: '1 GB', estimatedToolSupport: 'likely' }], 'next')),
    });
    const { user } = renderPage(<AISettings organizationId="org-1" />, { permissions: ADMIN });

    await screen.findByDisplayValue(ENDPOINT);
    await user.click(screen.getByTitle('Discover available models from Ollama/vLLM'));
    expect(await screen.findByRole('option', { name: /large-model/ })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: /small-model/ })).toBeInTheDocument();
    expect(api.calls.filter((c) => c.key === MODELS)).toHaveLength(2);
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
});

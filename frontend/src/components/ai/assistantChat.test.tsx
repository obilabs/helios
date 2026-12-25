/**
 * The two places a person writes to the assistant, drawn: the chat panel and
 * the command bar. A second message continues the session the first reply
 * named, and the page the person is on goes with each one.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { screen } from '@testing-library/react';
import { ChatPanel } from './ChatPanel';
import { CommandBar } from './CommandBar';
import { fakeApi, ok, renderPage } from '../../test/renderPage';

const CHAT = 'POST /api/v1/ai/chat';
const reply = {
  session_id: 'session-1', message: 'Hello there.', model: 'small', endpoint_used: 'primary',
  usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 1234 },
};

beforeEach(() => {
  localStorage.clear();
  Element.prototype.scrollIntoView = () => {};
});

describe('the assistant', () => {
  it('chat panel: shows the reply and its tokens, and continues the session', async () => {
    const api = fakeApi({ [CHAT]: ok(reply) });
    const { user } = renderPage(<ChatPanel isOpen aiEnabled onClose={() => {}} />, { permissions: ['ai:write'] });

    const box = screen.getByPlaceholderText('Ask anything about your workspace...');
    await user.type(box, 'First{Enter}');
    expect(await screen.findByText('Hello there.')).toBeInTheDocument();
    expect(screen.getByText('1234 tokens')).toBeInTheDocument();
    await user.type(box, 'Second{Enter}');
    expect(await screen.findAllByText('Hello there.')).toHaveLength(2);

    const page = window.location.pathname;
    expect(api.calls.map((c) => c.body)).toEqual([
      { message: 'First', session_id: null, page_context: page, include_history: true },
      { message: 'Second', session_id: 'session-1', page_context: page, include_history: true },
    ]);
  });

  it('command bar: shows the reply and continues the session', async () => {
    const api = fakeApi({ [CHAT]: ok(reply) });
    const { user } = renderPage(<CommandBar isOpen aiEnabled onClose={() => {}} onNavigate={() => {}} />, { permissions: ['ai:write'] });

    const box = screen.getByPlaceholderText('Ask anything or type a command...');
    await user.type(box, 'First{Enter}');
    expect(await screen.findByText(/Hello there\./)).toBeInTheDocument();
    await user.type(box, '{Enter}');
    await expect.poll(() => api.calls.length).toBe(2);

    const page = window.location.pathname;
    expect(api.calls.map((c) => c.body)).toEqual([
      { message: 'First', session_id: null, page_context: page },
      { message: 'First', session_id: 'session-1', page_context: page },
    ]);
  });
});

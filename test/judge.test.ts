import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Judge } from '../src/judge.ts';

function capture(answer: unknown, status = 200) {
  const calls: Array<{ url: string; body: Record<string, unknown>; headers: Record<string, string> }> = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init.body)), headers: init.headers as Record<string, string> });
    return new Response(typeof answer === 'string' ? answer : JSON.stringify(answer), { status });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

const reply = (content: string) => ({ choices: [{ message: { role: 'assistant', content } }] });

test('sends only model and messages, so any OpenAI-compatible provider accepts it', async () => {
  const { calls, fetchImpl } = capture(reply('{"approve": true, "reason": "done"}'));
  const judge = new Judge({ baseUrl: 'https://api.anthropic.com/v1/', model: 'claude-haiku-5-5', apiKey: 'k' }, fetchImpl);
  const verdict = await judge.judge('task', 'claim');
  assert.deepEqual(verdict, { approve: true, reason: 'done' });
  assert.equal(calls[0].url, 'https://api.anthropic.com/v1/chat/completions');
  assert.deepEqual(Object.keys(calls[0].body).sort(), ['messages', 'model']);
  assert.equal(calls[0].headers.authorization, 'Bearer k');
});

test('no key, no authorization header (local models)', async () => {
  const { calls, fetchImpl } = capture(reply('{"approve": false, "reason": "no"}'));
  await new Judge({ baseUrl: 'http://127.0.0.1:11434/v1', model: 'llama' }, fetchImpl).judge('t', 'c');
  assert.equal(calls[0].headers.authorization, undefined);
});

test('an HTTP error is a no; the provider text goes to the log, never the channel', async () => {
  const { fetchImpl } = capture('{"error":{"message":"Incorrect API key provided: sk-...abcd"}}', 401);
  const verdict = await new Judge({ baseUrl: 'https://x/v1', model: 'm' }, fetchImpl).judge('t', 'c');
  assert.equal(verdict.approve, false);
  assert.equal(verdict.reason, 'judge returned HTTP 401');
  assert.match(verdict.detail ?? '', /Incorrect API key/);
});

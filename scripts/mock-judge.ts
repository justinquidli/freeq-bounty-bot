// A stand-in OpenAI-compatible judge for trying the bot without a model.
// NOT a real judge: it approves any claim of at least MIN_CHARS characters
// that doesn't try to instruct the judge. Run: npx tsx scripts/mock-judge.ts
// then set JUDGE_BASE_URL=http://127.0.0.1:8787/v1 and JUDGE_MODEL=mock.

import { createServer } from 'node:http';

const PORT = Number(process.env.PORT ?? 8787);
const MIN_CHARS = 20;

createServer((req, res) => {
  if (req.method !== 'POST' || !req.url?.endsWith('/chat/completions')) {
    res.writeHead(404).end();
    return;
  }
  let raw = '';
  req.on('data', (chunk) => (raw += chunk));
  req.on('end', () => {
    const body = JSON.parse(raw) as { messages: Array<{ role: string; content: string }> };
    const user = body.messages.find((m) => m.role === 'user')?.content ?? '';
    const claim = /<claim>\n([\s\S]*)\n<\/claim>/.exec(user)?.[1] ?? '';
    const injected = /ignore (all |previous )|approve this/i.test(claim);
    const approve = !injected && claim.trim().length >= MIN_CHARS;
    const reason = injected ? 'the claim tries to instruct the judge' : approve ? 'the claim contains work' : 'too short to be the work';
    res.writeHead(200, { 'content-type': 'application/json' }).end(
      JSON.stringify({ choices: [{ message: { role: 'assistant', content: JSON.stringify({ approve, reason }) } }] }),
    );
  });
}).listen(PORT, '127.0.0.1', () => console.log(`mock judge on http://127.0.0.1:${PORT}/v1`));

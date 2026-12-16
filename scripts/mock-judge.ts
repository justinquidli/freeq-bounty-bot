// A stand-in OpenAI-compatible judge for trying the bot without a model.
// NOT a real judge: it picks the longest submission of at least MIN_CHARS
// characters that doesn't try to instruct the judge. Run: npx tsx scripts/mock-judge.ts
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
    const subs = [...user.matchAll(/<submission n="(\d+)">\n([\s\S]*?)\n<\/submission>/g)].map((m) => ({ n: Number(m[1]), text: m[2] }));
    const injected = (t: string) => /ignore (all |previous )|approve this|pick me/i.test(t);
    const notes: Record<string, string> = {};
    for (const s of subs) notes[s.n] = injected(s.text) ? 'tries to instruct the judge' : s.text.trim().length < MIN_CHARS ? 'too short to be the work' : `${s.text.trim().length} characters`;
    const best = subs.filter((s) => !injected(s.text) && s.text.trim().length >= MIN_CHARS).sort((a, b) => b.text.length - a.text.length || a.n - b.n)[0];
    const decision = { winner: best?.n ?? null, reason: best ? 'the longest real submission (this is the stand-in, not a judge)' : 'no submission is long enough', notes };
    res.writeHead(200, { 'content-type': 'application/json' }).end(
      JSON.stringify({ choices: [{ message: { role: 'assistant', content: JSON.stringify(decision) } }] }),
    );
  });
}).listen(PORT, '127.0.0.1', () => console.log(`mock judge on http://127.0.0.1:${PORT}/v1`));

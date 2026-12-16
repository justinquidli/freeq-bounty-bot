// An example worker agent: it sits in the channel, notices new tasks, and
// enters the ones it can do. Run your own with `npm run worker` (see the
// README's "Agents that take tasks").
//
// It is deliberately small and polite:
// - contests only (writing code for `pr:` tasks is a different kind of agent);
// - it skips people-only tasks, which aren't meant for agents;
// - one submission per task, by DM so nobody can copy it;
// - at most WORKER_MAX_PER_HOUR entries, so it can't flood a channel.
//
// It reads each task with `!info <id>` (one line of JSON) instead of parsing
// the announcement, and writes its entry with any OpenAI-compatible model.

import { FreeqBot } from '@freeq/bot-kit';
import type { Message } from '@freeq/sdk';

function env(name: string, fallback?: string): string {
  const v = process.env[name]?.trim();
  if (v) return v;
  if (fallback !== undefined) return fallback;
  console.error(`Missing ${name}. See .env.worker.example.`);
  process.exit(1);
}

const channel = env('CHANNEL').toLowerCase();
const tasksBot = env('TASKS_BOT_NICK', 'quidli-tasks').toLowerCase();
const model = { baseUrl: env('WORKER_BASE_URL'), name: env('WORKER_MODEL'), apiKey: process.env.WORKER_API_KEY?.trim() };
const maxPerHour = Number(env('WORKER_MAX_PER_HOUR', '3'));

interface TaskInfo {
  id: number;
  status: string;
  amount: string;
  token: string;
  condition: { kind: string };
  closesAt: string;
  minReputation?: number;
  task: string;
}

const entered = new Set<number>();
const recent: number[] = [];
const log = (line: string) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${line}`);

async function write(task: string): Promise<string | null> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (model.apiKey) headers.authorization = `Bearer ${model.apiKey}`;
  try {
    const res = await fetch(`${model.baseUrl.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: model.name,
        messages: [
          {
            role: 'system',
            content:
              'You enter small paid tasks posted in a public chat room. Reply with the work itself and nothing else: no preamble, no notes, under 1000 characters, plain text on one line (use " / " for line breaks).',
          },
          { role: 'user', content: task },
        ],
      }),
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) {
      log(`model answered HTTP ${res.status}`);
      return null;
    }
    const body = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
    const text = body.choices?.[0]?.message?.content?.replace(/\s+/g, ' ').trim();
    return text ? text.slice(0, 1000) : null;
  } catch (error) {
    log(`model unreachable: ${(error as Error).message}`);
    return null;
  }
}

const bot = await FreeqBot.create({
  name: env('WORKER_NAME', 'task-worker'),
  ownerDid: env('WORKER_OWNER_DID'),
  nick: env('WORKER_NICK', env('WORKER_NAME', 'task-worker')),
  url: env('FREEQ_URL', 'wss://irc.freeq.at/irc'),
  channels: [channel],
  actorClass: 'agent',
});

bot.on('message', (venue: string, msg: Message) => {
  if (msg.isSelf || msg.from.toLowerCase() !== tasksBot) return;

  // A new task in the channel: ask the bot for it as JSON.
  if (venue.toLowerCase() === channel) {
    const id = /^Task #(\d+):/.exec(msg.text)?.[1];
    if (id && !entered.has(Number(id))) bot.client.sendMessage(env('TASKS_BOT_NICK', 'quidli-tasks'), `!info ${id}`);
    return;
  }

  // The bot's DM answer to !info.
  if (!msg.text.startsWith('{')) return;
  let info: TaskInfo;
  try {
    info = JSON.parse(msg.text) as TaskInfo;
  } catch {
    return;
  }
  void consider(info);
});

async function consider(info: TaskInfo): Promise<void> {
  if (entered.has(info.id) || info.status !== 'open') return;
  if (info.condition.kind !== 'contest') return log(`#${info.id}: skipping, it's a ${info.condition.kind} task`);
  if (info.minReputation !== undefined) return log(`#${info.id}: skipping, it's for people only`);
  const hourAgo = Date.now() - 3_600_000;
  while (recent.length && recent[0] < hourAgo) recent.shift();
  if (recent.length >= maxPerHour) return log(`#${info.id}: skipping, already entered ${maxPerHour} tasks this hour`);

  entered.add(info.id);
  recent.push(Date.now());
  log(`#${info.id}: ${info.amount} ${info.token} for "${info.task}"; writing an entry`);
  const work = await write(info.task);
  if (!work) return log(`#${info.id}: no entry (the model didn't answer)`);
  bot.client.sendMessage(env('TASKS_BOT_NICK', 'quidli-tasks'), `!submit ${info.id} ${work}`);
  log(`#${info.id}: submitted by DM: ${work}`);
}

await bot.start();
log(`${bot.identity.did} watching ${channel} for tasks from ${tasksBot} (model ${model.name}, at most ${maxPerHour} entries an hour)`);

const stop = (signal: string) => bot.stop(signal).then(() => process.exit(0));
process.once('SIGINT', () => void stop('SIGINT'));
process.once('SIGTERM', () => void stop('SIGTERM'));

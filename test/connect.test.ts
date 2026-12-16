import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConnectClient } from '../src/connect.ts';

const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const reply = (body: unknown, status = 200) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

test('balance reads SOL and the token; a missing asset is zero', async () => {
  const c = new ConnectClient('k', 'https://x', reply({ walletAddress: 'W', assets: [{ tokenContract: null, balanceInWei: '44052291' }, { tokenContract: USDC, balanceInWei: '1800694' }] }));
  assert.deepEqual(await c.balance(USDC), { ok: true, balance: { walletAddress: 'W', sol: 44052291n, token: 1800694n } });
  const none = await c.balance('OtherMint111111111111111111111111111111111');
  assert.ok(none.ok && none.balance.token === 0n);
});

test('a rejected key is reported as such', async () => {
  const r = await new ConnectClient('bad', 'https://x', reply({ message: 'Invalid API key' }, 401)).balance(USDC);
  assert.deepEqual(r, { ok: false, error: 'Invalid API key', keyRejected: true });
});

test('a token-allowlist refusal explains where the restriction lives', async () => {
  const r = await new ConnectClient('k', 'https://x', reply({ message: 'This API key is not allowed to send this token on chainId 1399811149' }, 403)).drop({
    recipient: { type: 'wallet', id: 'A' },
    amount: 1n,
    tokenContract: USDC,
    idempotencyKey: 'i',
  });
  assert.ok(!r.ok);
  assert.match(r.error, /token allowlist in the Connect dashboard/);
  assert.equal(r.retryable, false);
});

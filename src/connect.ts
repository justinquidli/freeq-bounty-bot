// Quidli Connect Smart Send: POST /drop from the API key owner's embedded wallet.
// Docs: https://connect.quid.li · MCP equivalent: connect_drop.

import type { ConnectRecipient } from './payee.ts';

export const SOLANA_CHAIN_ID = 1399811149;

export interface DropRequest {
  recipient: ConnectRecipient;
  /** Smallest units of the token. */
  amount: bigint;
  /** SPL mint, or null for native SOL. */
  tokenContract: string | null;
  /** Reuse the same key on retry: Connect then never sends twice. */
  idempotencyKey: string;
}

export type DropResult = { ok: true; transferHash: string } | { ok: false; error: string; retryable: boolean };

export interface WalletBalance {
  walletAddress: string;
  /** Smallest units of native SOL that can be spent. */
  sol: bigint;
  /** Smallest units held of the configured token (0 when absent). */
  token: bigint;
}

export type BalanceResult = { ok: true; balance: WalletBalance } | { ok: false; error: string; keyRejected: boolean };

/** About 0.003 SOL: one transfer fee plus rent for a recipient's first token account (~0.00204 SOL). */
export const MIN_SOL_FOR_A_PAYOUT = 3_000_000n;

export class ConnectClient {
  constructor(
    private readonly apiKey: string,
    private readonly baseUrl = 'https://api.connect.quid.li',
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  /** GET /drop/balance: proves the key works and shows what the Connect wallet can pay. */
  async balance(tokenContract: string | null): Promise<BalanceResult> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}/drop/balance?chainId=${SOLANA_CHAIN_ID}`, {
        headers: { accept: 'application/json', 'x-api-key': this.apiKey },
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      return { ok: false, error: `Connect unreachable: ${(error as Error).message}`, keyRejected: false };
    }
    const body = (await res.json().catch(() => ({}))) as {
      walletAddress?: string;
      message?: string | string[];
      assets?: Array<{ tokenContract: string | null; balanceInWei: string }>;
    };
    if (!res.ok) {
      const message = Array.isArray(body.message) ? body.message.join('; ') : (body.message ?? `HTTP ${res.status}`);
      return { ok: false, error: message, keyRejected: res.status === 401 || res.status === 403 };
    }
    // Zero balances are omitted, so a missing asset means 0.
    const held = (contract: string | null) => BigInt(body.assets?.find((a) => (a.tokenContract ?? null) === contract)?.balanceInWei ?? '0');
    return { ok: true, balance: { walletAddress: body.walletAddress ?? '', sol: held(null), token: held(tokenContract) } };
  }

  /**
   * POST /lookup: the Solana wallet Connect pays this recipient at. null while Connect is still
   * provisioning a first-time recipient (they can't be the payer then). Wallet recipients are their own address.
   */
  async solanaWalletOf(recipient: ConnectRecipient): Promise<{ ok: true; wallet: string | null } | { ok: false; error: string }> {
    if (recipient.type === 'wallet') return { ok: true, wallet: recipient.id };
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}/lookup`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json', 'x-api-key': this.apiKey },
        body: JSON.stringify({ recipients: [recipient] }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      return { ok: false, error: `Connect unreachable: ${(error as Error).message}` };
    }
    if (!res.ok) return { ok: false, error: `Connect answered HTTP ${res.status}` };
    const body = (await res.json().catch(() => ({}))) as { status?: string; results?: Array<{ solWalletAddress?: string | null }> };
    return { ok: true, wallet: body.status === 'completed' ? (body.results?.[0]?.solWalletAddress ?? null) : null };
  }

  /** GET /scores/{platform}/{id}: the Quidli score (0–100) of a recipient, or null when Connect has too little to go on. */
  async quidliScore(recipient: ConnectRecipient): Promise<{ ok: true; score: number | null } | { ok: false; error: string }> {
    let res: Response;
    try {
      // Keyless on purpose: a reputation check must stay a read. A keyed lookup can make
      // Connect set up an account and wallet for the person being checked.
      res = await this.fetchImpl(`${this.baseUrl}/scores/${recipient.type}/${encodeURIComponent(recipient.id)}`, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(15_000),
      });
    } catch (error) {
      return { ok: false, error: `Connect unreachable: ${(error as Error).message}` };
    }
    if (!res.ok) return { ok: false, error: `Connect answered HTTP ${res.status}` };
    const body = (await res.json().catch(() => ({}))) as { quidliScore?: unknown };
    return { ok: true, score: typeof body.quidliScore === 'number' ? body.quidliScore : null };
  }

  async drop(req: DropRequest): Promise<DropResult> {
    // 202 means Connect is still provisioning the recipient's wallet: retry with the same key.
    for (let attempt = 0; attempt < 10; attempt++) {
      let res: Response;
      try {
        res = await this.fetchImpl(`${this.baseUrl}/drop`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json', 'x-api-key': this.apiKey },
          body: JSON.stringify({
            idempotencyKey: req.idempotencyKey,
            chainId: SOLANA_CHAIN_ID,
            tokenContract: req.tokenContract,
            amountInWeiPerRecipient: req.amount.toString(),
            recipients: [req.recipient],
          }),
          signal: AbortSignal.timeout(60_000),
        });
      } catch (error) {
        return { ok: false, error: `Connect unreachable: ${(error as Error).message}`, retryable: true };
      }

      const body = (await res.json().catch(() => ({}))) as { transferHash?: string; message?: string | string[]; status?: string };
      if (res.status === 201 && body.transferHash) return { ok: true, transferHash: body.transferHash };
      if (res.status === 202) {
        await new Promise((r) => setTimeout(r, 3_000));
        continue;
      }
      const message = Array.isArray(body.message) ? body.message.join('; ') : (body.message ?? `HTTP ${res.status}`);
      // A key restricted to other tokens (set on the key in the Connect dashboard) refuses before sending anything.
      const hint = /not allowed to send this token/i.test(message) ? ' (this API key has a token allowlist in the Connect dashboard: add this token, or use another key)' : '';
      return { ok: false, error: message + hint, retryable: res.status >= 500 || res.status === 429 };
    }
    return { ok: false, error: 'Connect is still provisioning the recipient; try again shortly', retryable: true };
  }
}

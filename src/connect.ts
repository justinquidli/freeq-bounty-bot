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

export class ConnectClient {
  constructor(
    private readonly apiKey: string,
    private readonly baseUrl = 'https://api.connect.quid.li',
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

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
      return { ok: false, error: message, retryable: res.status >= 500 || res.status === 429 };
    }
    return { ok: false, error: 'Connect is still provisioning the recipient; try again shortly', retryable: true };
  }
}

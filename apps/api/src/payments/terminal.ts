import type { FastifyInstance } from "fastify";
import { HttpError } from "../errors.js";
import { ProviderUnreachable, type PaymentProvider, type ProviderResult, type TerminalRequest } from "./provider.js";

/** A card payment that has an answer; it never changes again. */
export const FINAL = new Set(["approved", "declined", "cancelled", "failed"]);

/** How long a start call may still be on its way to the terminal before a status check is worth asking. */
const START_GRACE_MS = 60_000;

/**
 * A card_transactions row joined with its terminal (provider, terminal_ref) and, for a refund,
 * the original payment's provider reference (original_ref).
 */
export type CardRow = Record<string, unknown>;

export function providerOf(app: FastifyInstance, name: string): PaymentProvider {
  const p = app.paymentProviders.get(name);
  if (!p) throw new HttpError(503, "provider_unavailable", `Card provider "${name}" is not set up on this server`);
  return p;
}

const toRequest = (row: CardRow): TerminalRequest => ({
  id: row.id as string,
  kind: row.kind as "sale" | "refund",
  amount: row.amount as number,
  currency: row.currency as string,
  terminalRef: row.terminal_ref as string,
  originalRef: (row.original_ref as string | null) ?? null,
});

/**
 * Stores what the provider said. A final answer is never overwritten, so a late or
 * repeated status call cannot turn an approved payment back into something else.
 * Returns the row, or undefined when it was already final. An answer always moves updated_at at
 * least a millisecond past created_at, which is how a payment still starting is told from one asked about.
 */
export async function saveResult(app: FastifyInstance, id: string, result: ProviderResult | { status: "unknown"; message: string }) {
  const r = result as ProviderResult;
  const { rows } = await app.db.query(
    `UPDATE card_transactions SET status = $2, provider_ref = COALESCE($3, provider_ref), auth_code = COALESCE($4, auth_code),
            card_brand = COALESCE($5, card_brand), card_last4 = COALESCE($6, card_last4), message = $7,
            wallet = COALESCE($8, wallet), updated_at = GREATEST(now(), created_at + interval '1 millisecond')
      WHERE id = $1 AND status NOT IN ('approved', 'declined', 'cancelled', 'failed')
      RETURNING *`,
    [id, r.status, r.providerRef ?? null, r.authCode ?? null, r.cardBrand ?? null, r.cardLast4 ?? null, r.message ?? null, r.wallet ?? null],
  );
  return rows[0];
}

/** Asks the terminal's provider to start, check or cancel a payment, and saves the answer. */
export async function askTerminal(app: FastifyInstance, row: CardRow, how: "start" | "status" | "cancel") {
  const provider = providerOf(app, row.provider as string);
  try {
    const req = toRequest(row);
    const result =
      how === "start"
        ? await provider.start(req)
        : how === "status"
          ? await provider.status(req, (row.provider_ref as string) ?? null)
          : await provider.cancel(req, (row.provider_ref as string) ?? null);
    return await saveResult(app, row.id as string, result);
  } catch (err) {
    if (!(err instanceof ProviderUnreachable)) throw err;
    // The request may or may not have reached the terminal: it must be checked again, never retried blind.
    return await saveResult(app, row.id as string, { status: "unknown", message: err.message });
  }
}

/**
 * Asks the provider what happened to a payment that is not final. While the first request is
 * still starting the terminal (nothing saved since the row was made), the provider is not
 * asked yet: it may not know the payment, and the answer would be wrong.
 */
export async function checkTerminal(app: FastifyInstance, row: CardRow) {
  const starting =
    (row.updated_at as Date).getTime() === (row.created_at as Date).getTime() && Date.now() - (row.created_at as Date).getTime() < START_GRACE_MS;
  if (!FINAL.has(row.status as string) && !starting) await askTerminal(app, row, "status");
}

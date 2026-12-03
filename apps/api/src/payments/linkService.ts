import { randomBytes } from "node:crypto";
import { formatMoney } from "@pos/core";
import type { FastifyInstance } from "fastify";
import { withTx, type Db, type Tx } from "../db.js";
import { HttpError } from "../errors.js";
import { LINK_PROVIDERS, type LinkProvider, type LinkProviderId, type LinkRequest, type LinkResult, type LinkStatus } from "./links.js";

export const FINAL_LINK = new Set<LinkStatus>(["paid", "declined", "expired", "cancelled", "failed"]);

export interface OnlinePaymentSettings {
  link_minutes: number;
  bnpl_min: number;
  bnpl_max: number;
}

export const DEFAULT_SETTINGS: OnlinePaymentSettings = { link_minutes: 15, bnpl_min: 10_000, bnpl_max: 500_000 };

export async function onlineSettings(db: Db | Tx, tenantId: string): Promise<OnlinePaymentSettings> {
  const { rows } = await db.query("SELECT link_minutes, bnpl_min, bnpl_max FROM online_payment_settings WHERE tenant_id = $1", [tenantId]);
  return rows[0] ?? DEFAULT_SETTINGS;
}

/** The customer's page for a link: <PUBLIC_URL>/pay/<token>. */
export const payUrl = (token: string) => {
  const base = process.env.PUBLIC_URL?.replace(/\/$/, "") ?? "";
  return `${base}/pay/${token}`;
};

export const newToken = () => randomBytes(18).toString("base64url");

export function providerFor(app: FastifyInstance, id: string): LinkProvider {
  const p = app.linkProviders.get(id as LinkProviderId);
  if (!p) throw new HttpError(503, "provider_unavailable", `${id} is not set up on this server`);
  return p;
}

export function linkRequest(r: Record<string, unknown>, originalRef?: string | null): LinkRequest {
  return {
    id: r.id as string,
    kind: r.kind as "sale" | "refund",
    amount: r.amount as number,
    currency: "AED",
    token: r.token as string,
    phone: (r.phone as string | null) ?? null,
    originalRef: originalRef ?? null,
  };
}

/**
 * Stores what the provider said. A final answer is never overwritten, so a late status call
 * cannot undo a payment, and a payment that landed just as the cashier cancelled stays paid.
 */
export async function saveLink(db: Db | Tx, id: string, res: LinkResult) {
  const { rows } = await db.query(
    `UPDATE payment_links SET status = $2, provider_ref = COALESCE($3, provider_ref), checkout_url = COALESCE($4, checkout_url),
            message = COALESCE($5, message), paid_at = CASE WHEN $2 = 'paid' THEN COALESCE(paid_at, now()) ELSE paid_at END,
            updated_at = now()
      WHERE id = $1 AND status = 'pending' RETURNING *`,
    [id, res.status, res.providerRef ?? null, res.checkoutUrl ?? null, res.message ?? null],
  );
  return rows[0] ?? (await db.query("SELECT * FROM payment_links WHERE id = $1", [id])).rows[0];
}

/** Open links past their time become expired, so the customer can no longer pay them. */
export async function expireLinks(db: Db | Tx, tenantId: string) {
  await db.query(
    `UPDATE payment_links SET status = 'expired', message = 'The link expired', updated_at = now()
      WHERE tenant_id = $1 AND status = 'pending' AND kind = 'sale' AND expires_at <= now()`,
    [tenantId],
  );
}

/** What the till and the back office see about a link. */
export function linkView(r: Record<string, unknown>) {
  const p = LINK_PROVIDERS[r.provider as LinkProviderId];
  return {
    id: r.id as string,
    provider: r.provider as LinkProviderId,
    providerLabel: p?.label ?? (r.provider as string),
    instalments: p?.instalments ?? 1,
    kind: r.kind as "sale" | "refund",
    amount: r.amount as number,
    status: r.status as LinkStatus,
    url: (r.checkout_url as string | null) ?? payUrl(r.token as string),
    providerRef: (r.provider_ref as string | null) ?? null,
    message: (r.message as string | null) ?? null,
    expiresAt: r.expires_at as Date,
    phone: (r.phone as string | null) ?? null,
    refundOf: (r.refund_of as string | null) ?? null,
  };
}

interface RefundInput {
  id: string;
  tenantId: string;
  storeId: string;
  registerId: string | null;
  refundOf: string;
  amount: number;
  orderId: string | null;
  userId: string;
}

/**
 * Sends money back to the customer's Tabby, Tamara or card. Asking twice with the same id
 * gives the one refund. The amount can never go over what is left on the original payment.
 */
export async function refundLink(app: FastifyInstance, b: RefundInput) {
  const existing = await app.db.query("SELECT * FROM payment_links WHERE id = $1 AND tenant_id = $2", [b.id, b.tenantId]);
  if (existing.rows[0]) return { row: existing.rows[0], created: false };
  // Locking the original makes two refunds of the same payment at the same time wait for each other.
  const row = await withTx(app.db, async (tx) => {
    // The same id arriving twice at once: the second waits here, then finds the first.
    await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [b.id]);
    const again = (await tx.query("SELECT * FROM payment_links WHERE id = $1 AND tenant_id = $2", [b.id, b.tenantId])).rows[0];
    if (again) return { ...again, original_ref: null, repeat: true };
    const orig = (await tx.query("SELECT * FROM payment_links WHERE id = $1 AND tenant_id = $2 AND kind = 'sale' FOR UPDATE", [b.refundOf, b.tenantId])).rows[0];
    if (!orig || orig.status !== "paid") throw new HttpError(409, "not_paid", "That payment was not paid by link, so it can't be refunded to it");
    const done = await tx.query("SELECT COALESCE(SUM(amount), 0)::int AS n FROM payment_links WHERE refund_of = $1 AND status IN ('paid', 'pending')", [orig.id]);
    const left = orig.amount - done.rows[0].n;
    if (b.amount > left) throw new HttpError(409, "over_refund", `Only AED ${formatMoney(Math.max(0, left))} is left to refund on that payment`);
    const ins = await tx.query(
      `INSERT INTO payment_links (id, tenant_id, store_id, register_id, provider, kind, amount, token, order_id, refund_of, created_by, expires_at)
       VALUES ($1, $2, $3, $4, $5, 'refund', $6, $7, $8, $9, $10, now()) RETURNING *`,
      [b.id, b.tenantId, b.storeId, b.registerId, orig.provider, b.amount, newToken(), b.orderId, orig.id, b.userId],
    );
    return { ...ins.rows[0], original_ref: orig.provider_ref as string | null, repeat: false };
  });
  if (row.repeat) return { row, created: false };
  let saved;
  try {
    saved = await saveLink(app.db, row.id, await providerFor(app, row.provider).create(linkRequest(row, row.original_ref)));
  } catch (err) {
    saved = await saveLink(app.db, row.id, { status: "failed", message: (err as Error).message });
  }
  return { row: saved, created: true };
}

/**
 * Paid links to look at, for a payment_links row aliased l: a sale the customer paid that never
 * reached a bill and was not refunded in full, or a refund that went back but was never rung up
 * while its sale is on a bill. A manager can mark either one as sorted.
 */
export const LINK_PROBLEM_SQL = `l.resolved_at IS NULL AND l.status = 'paid' AND l.updated_at < now() - interval '10 minutes'
  AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.pay_link_id = l.id) AND (
    (l.kind = 'sale' AND l.amount > (SELECT COALESCE(SUM(r.amount), 0) FROM payment_links r WHERE r.refund_of = l.id AND r.status = 'paid'))
    OR (l.kind = 'refund' AND EXISTS (SELECT 1 FROM payments p WHERE p.pay_link_id = l.refund_of)))`;

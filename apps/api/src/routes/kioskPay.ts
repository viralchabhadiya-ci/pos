import type { FastifyInstance } from "fastify";
import { withTx, type Db, type Tx } from "../db.js";
import { HttpError } from "../errors.js";
import { createTickets } from "../kitchen/tickets.js";
import { askTerminal, checkTerminal, FINAL, providerOf, type CardRow } from "../payments/terminal.js";

/**
 * Paying by card on a self-order kiosk. The guest's order is made first (a web order that
 * waits to be paid); the card machine at the kiosk is then asked for that amount, taken from
 * the order itself and never from the kiosk page. When the card is approved the order is paid
 * and goes to the kitchen at once; a till records the sale later with one tap.
 */

/** A card machine is only waited on this long before it counts as free again. */
const BUSY_MINUTES = 3;
/** Payments older than this are not looked at again by the background check. */
const SWEEP_MINUTES = 30;

interface KioskOrder {
  id: string;
  tenant_id: string;
  store_id: string;
  kiosk_id: string;
  status: string;
  seq: number;
  name: string | null;
  note: string | null;
  lines: { variantId: string; name: string; qty: number; modifiers?: { name: string }[] }[];
  total: number;
  paid_at: Date | null;
  kiosk_active: boolean;
  counter_payment: boolean;
}

/** What the kiosk page learns about a payment. */
export interface KioskPaymentView {
  id: string;
  status: string;
  amount: number;
  message: string | null;
  cardBrand: string | null;
  cardLast4: string | null;
  wallet: string | null;
}

const view = (c: CardRow): KioskPaymentView => ({
  id: c.id as string,
  status: c.status as string,
  amount: c.amount as number,
  message: (c.message as string | null) ?? null,
  cardBrand: (c.card_brand as string | null) ?? null,
  cardLast4: (c.card_last4 as string | null) ?? null,
  wallet: (c.wallet as string | null) ?? null,
});

export async function loadKioskOrder(db: Db | Tx, token: string): Promise<KioskOrder> {
  const { rows } = await db.query(
    `SELECT w.id, w.tenant_id, w.store_id, w.kiosk_id, w.status, w.seq, w.name, w.note, w.lines, w.total, w.paid_at,
            k.active AS kiosk_active, k.counter_payment
       FROM web_orders w JOIN kiosks k ON k.id = w.kiosk_id
      WHERE w.token = $1 AND w.channel = 'kiosk'`,
    [token],
  );
  if (!rows[0]) throw new HttpError(404, "not_found", "Order not found");
  return rows[0] as KioskOrder;
}

const cardOf = (db: Db | Tx, where: string, params: unknown[]) =>
  db.query(
    `SELECT c.*, t.name AS terminal_name, t.provider, t.terminal_ref
       FROM card_transactions c JOIN payment_terminals t ON t.id = c.terminal_id
      WHERE ${where}`,
    params,
  );

/** The order's latest card charge, or undefined. */
async function chargeOf(db: Db | Tx, orderId: string): Promise<CardRow | undefined> {
  return (await cardOf(db, "c.web_order_id = $1 AND c.kind = 'sale' ORDER BY c.created_at DESC LIMIT 1", [orderId])).rows[0];
}

/**
 * Marks the order paid and sends it to the kitchen, once. Safe to call again and again, from
 * the kiosk's poll, the till's list and the background check: only the first one does anything.
 */
export async function finalizeKioskPayment(db: Db, cardId: string): Promise<boolean> {
  return withTx(db, async (tx) => {
    const c = (await tx.query("SELECT id, amount, web_order_id FROM card_transactions WHERE id = $1 AND status = 'approved' AND web_order_id IS NOT NULL", [cardId])).rows[0];
    if (!c) return false;
    const w = (
      await tx.query("SELECT id, tenant_id, store_id, status, seq, name, note, lines, paid_at FROM web_orders WHERE id = $1 FOR UPDATE", [c.web_order_id])
    ).rows[0] as Omit<KioskOrder, "kiosk_id" | "total" | "kiosk_active" | "counter_payment"> | undefined;
    if (!w || w.paid_at) return false;
    await tx.query(
      `UPDATE web_orders SET paid_at = now(), status = CASE WHEN status = 'new' THEN 'accepted' ELSE status END,
              accepted_at = CASE WHEN status = 'new' THEN COALESCE(accepted_at, now()) ELSE accepted_at END WHERE id = $1`,
      [w.id],
    );
    // The money is taken either way; a cancelled order gets no food, and the owner's reconciliation lists the charge to refund.
    if (w.status !== "cancelled") {
      await createTickets(tx, {
        id: w.id,
        tenantId: w.tenant_id,
        storeId: w.store_id,
        webOrderId: w.id,
        label: `Order ${w.seq % 1000}${w.name ? ` · ${w.name}` : ""}`,
        lines: w.lines.map((l, i) => ({
          lineId: `k${i + 1}`,
          variantId: l.variantId,
          name: l.name,
          qty: l.qty,
          modifiers: (l.modifiers ?? []).map((m) => m.name),
          note: i === 0 ? w.note : null,
        })),
      });
    }
    await tx.query(`INSERT INTO audit_log (tenant_id, action, entity, entity_id, data) VALUES ($1, 'kiosk.paid', 'web_order', $2, $3)`, [
      w.tenant_id,
      w.id,
      JSON.stringify({ cardTransactionId: c.id, amount: c.amount, ...(w.status === "cancelled" ? { orderWasCancelled: true } : {}) }),
    ]);
    return true;
  });
}

/** Asks the card machine about a payment that has no answer yet, and finishes the order if it was approved. */
export async function settleKioskPayment(app: FastifyInstance, cardId: string): Promise<CardRow | undefined> {
  let row = (await cardOf(app.db, "c.id = $1", [cardId])).rows[0];
  if (!row) return undefined;
  if (!FINAL.has(row.status)) {
    await checkTerminal(app, row);
    row = (await cardOf(app.db, "c.id = $1", [cardId])).rows[0];
  }
  if (row.status === "approved") await finalizeKioskPayment(app.db, cardId);
  return row;
}

/** The kiosk's view of its order: whether it is paid and how the card payment stands (asking the machine first, unless `ask` is off). */
export async function kioskPaymentView(app: FastifyInstance, order: KioskOrder, ask = true) {
  let charge = await chargeOf(app.db, order.id);
  if (charge && !FINAL.has(charge.status as string) && ask) charge = await settleKioskPayment(app, charge.id as string);
  else if (charge?.status === "approved" && !order.paid_at) await finalizeKioskPayment(app.db, charge.id as string);
  const fresh = charge ? (await app.db.query("SELECT paid_at FROM web_orders WHERE id = $1", [order.id])).rows[0] : { paid_at: order.paid_at };
  return { paid: !!fresh.paid_at, payment: charge ? view(charge) : null };
}

/** Starts the card machine for a waiting kiosk order. The same payment id again is a status check, never a second charge. */
export async function startKioskPayment(app: FastifyInstance, order: KioskOrder, paymentId: string): Promise<KioskPaymentView> {
  const existing = (await cardOf(app.db, "c.id = $1", [paymentId])).rows[0];
  if (existing) {
    if (existing.web_order_id !== order.id) throw new HttpError(404, "not_found", "Payment not found");
    return view((await settleKioskPayment(app, paymentId))!);
  }
  if (order.paid_at) throw new HttpError(409, "paid", "This order is already paid.");
  if (!order.kiosk_active || order.status !== "new") throw new HttpError(409, "wrong_state", "This order can no longer be paid here. Ask the staff.");

  // A charge already going for this order (another tap, another page) is the one to follow.
  const going = await chargeOf(app.db, order.id);
  if (going && going.status !== "declined" && going.status !== "cancelled" && going.status !== "failed") {
    return view((await settleKioskPayment(app, going.id as string))!);
  }

  const terminal = (
    await app.db.query("SELECT id, name, provider FROM payment_terminals WHERE kiosk_id = $1 AND tenant_id = $2 AND active", [order.kiosk_id, order.tenant_id])
  ).rows[0] as { id: string; name: string; provider: string } | undefined;
  if (!terminal) throw new HttpError(409, "no_terminal", "Paying by card is not available on this kiosk.");
  providerOf(app, terminal.provider);

  // One guest at a time at the card machine. A payment nobody finished is asked about first, so a walk-away does not block it.
  const others = await cardOf(app.db, `c.terminal_id = $1 AND c.status IN ('pending', 'unknown') AND c.created_at > now() - make_interval(mins => $2)`, [terminal.id, BUSY_MINUTES]);
  for (const o of others.rows) await settleKioskPayment(app, o.id as string);
  const busy = await app.db.query(
    `SELECT 1 FROM card_transactions WHERE terminal_id = $1 AND status IN ('pending', 'unknown') AND created_at > now() - make_interval(mins => $2) LIMIT 1`,
    [terminal.id, BUSY_MINUTES],
  );
  if (busy.rowCount) throw new HttpError(409, "terminal_busy", "The card machine is being used. Please wait a moment and try again.");

  let inserted = false;
  try {
    inserted = await withTx(app.db, async (tx) => {
      const r = await tx.query(
        `INSERT INTO card_transactions (id, tenant_id, register_id, kiosk_id, terminal_id, kind, amount, order_id, web_order_id, status)
         VALUES ($1, $2, NULL, $3, $4, 'sale', $5, $6, $6, 'pending') ON CONFLICT (id) DO NOTHING`,
        [paymentId, order.tenant_id, order.kiosk_id, terminal.id, order.total, order.id],
      );
      if (r.rowCount) {
        await tx.query(`INSERT INTO audit_log (tenant_id, action, entity, entity_id, data) VALUES ($1, 'card.sale_start', 'card_transaction', $2, $3)`, [
          order.tenant_id,
          paymentId,
          JSON.stringify({ amount: order.total, kioskId: order.kiosk_id, webOrderId: order.id }),
        ]);
      }
      return r.rowCount === 1;
    });
  } catch (err) {
    // Two taps at once: the database lets only one charge per order be going.
    if ((err as { code?: string }).code !== "23505") throw err;
    const racing = await chargeOf(app.db, order.id);
    if (!racing) throw err;
    return view((await settleKioskPayment(app, racing.id as string))!);
  }
  if (!inserted) return view((await settleKioskPayment(app, paymentId))!);

  await askTerminal(app, (await cardOf(app.db, "c.id = $1", [paymentId])).rows[0], "start");
  // Usually still waiting for the card; a machine that answers at once has the order finished here.
  const after = (await cardOf(app.db, "c.id = $1", [paymentId])).rows[0];
  if (after.status === "approved") await finalizeKioskPayment(app.db, paymentId);
  return view(after);
}

/** Stops a payment still waiting on the machine. If it went through, the answer says approved and the order is paid. */
export async function cancelKioskPayment(app: FastifyInstance, order: KioskOrder) {
  const charge = await chargeOf(app.db, order.id);
  if (charge && !FINAL.has(charge.status as string)) {
    await askTerminal(app, charge, "cancel");
    await app.db.query(`INSERT INTO audit_log (tenant_id, action, entity, entity_id, data) VALUES ($1, 'card.cancel', 'card_transaction', $2, $3)`, [
      order.tenant_id,
      charge.id,
      JSON.stringify({ amount: charge.amount, kioskId: order.kiosk_id }),
    ]);
  }
  return kioskPaymentView(app, (await loadOrderById(app.db, order.id))!);
}

async function loadOrderById(db: Db, id: string) {
  const { rows } = await db.query(
    `SELECT w.id, w.tenant_id, w.store_id, w.kiosk_id, w.status, w.seq, w.name, w.note, w.lines, w.total, w.paid_at,
            k.active AS kiosk_active, k.counter_payment
       FROM web_orders w JOIN kiosks k ON k.id = w.kiosk_id WHERE w.id = $1`,
    [id],
  );
  return rows[0] as KioskOrder | undefined;
}

/**
 * The guest gives up on an order that is not paid (the kiosk starts over). An order whose card
 * payment is going or done is never cancelled here: the answer says so and the kiosk follows it.
 */
export async function cancelKioskOrder(app: FastifyInstance, order: KioskOrder) {
  const state = await cancelKioskPayment(app, order);
  if (state.paid || (state.payment && !FINAL.has(state.payment.status))) return { status: "new", ...state };
  await app.db.query(
    `UPDATE web_orders SET status = 'cancelled', cancelled_at = now(), cancel_reason = 'Cancelled at the kiosk'
      WHERE id = $1 AND status = 'new' AND paid_at IS NULL`,
    [order.id],
  );
  const now = (await app.db.query("SELECT status FROM web_orders WHERE id = $1", [order.id])).rows[0];
  return { status: now.status as string, ...state };
}

/** Every kiosk payment still waiting for an answer, so an approval is never lost because the kiosk page was closed. */
export async function sweepKioskPayments(app: FastifyInstance, storeId: string | null = null): Promise<number> {
  const { rows } = await app.db.query(
    `SELECT c.id FROM card_transactions c JOIN kiosks k ON k.id = c.kiosk_id
      WHERE c.web_order_id IS NOT NULL AND c.status IN ('pending', 'unknown') AND c.created_at > now() - make_interval(mins => $1)
        AND ($2::uuid IS NULL OR k.store_id = $2)`,
    [SWEEP_MINUTES, storeId],
  );
  for (const r of rows) await settleKioskPayment(app, r.id as string).catch((err) => app.log.error(err, "kiosk payment check failed"));
  return rows.length;
}

export function startKioskPaymentWorker(app: FastifyInstance, intervalMs = 15_000) {
  const timer = setInterval(() => void sweepKioskPayments(app).catch((err) => app.log.error(err, "kiosk payment sweep failed")), intervalMs);
  timer.unref();
  return async () => clearInterval(timer);
}

import { useState, type FormEvent } from "react";
import { Modal } from "../components/Modal.js";
import { request } from "../lib/api.js";
import { emptyCart, type Cart, type CartCustomer, type CartLine } from "../lib/cart.js";
import { db } from "../lib/db.js";
import { money } from "../lib/format.js";
import { findSale } from "../lib/till.js";
import { Icon } from "../components/Icon.js";
import { t } from "../lib/i18n.js";

interface SoldLine {
  variantId: string | null;
  /** A gift card sold on the sale: what is on it is spent from the card, not refunded here. */
  giftCardCode?: string | null;
  name: string;
  qty: number;
  unitPrice: number;
  discountBp: number;
  /** The promotion discount the whole line got on the sale. */
  promoDiscount: number;
  promotionId: string | null;
  taxId: string | null;
  /** The service charge line of the sale: it is not an item to pick, it comes back with the goods. */
  serviceChargeBp?: number | null;
}

interface Sale {
  id: string;
  number: string;
  orderDiscountBp: number;
  lines: SoldLine[];
  customerId: string | null;
  /** What the sale took in points, the most a refund gives back as points. */
  paidInPoints: number;
}

const paidInPoints = (payments: { kind: string; amount: number }[]) =>
  payments.reduce((s, p) => s + (p.kind === "points" ? p.amount : 0), 0);

/**
 * Refunds always start from the original receipt so the credit note links to it and
 * the server can stop a second refund of the same items.
 */
export function RefundDialog({ onStart, onCancel }: { onStart: (cart: Cart) => void; onCancel: () => void }) {
  const [number, setNumber] = useState("");
  const [sale, setSale] = useState<Sale | null>(null);
  const [picked, setPicked] = useState<Record<number, number>>({});
  const [error, setError] = useState<string | null>(null);

  const lookup = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    const hit = await findSale(number);
    if (!hit) return setError(t("No sale found with that receipt number"));
    if ("remote" in hit) {
      try {
        const full = await request<{
          id: string;
          number: string;
          order_discount_bp?: number;
          customer_id?: string | null;
          payments?: { kind: string; amount: number }[];
          lines: {
            name: string;
            qty: number | string;
            unit_price: number;
            variant_id: string | null;
            gift_card_code?: string | null;
            discount_bp: number;
            promo_discount?: number;
            promotion_id?: string | null;
            tax_id: string | null;
            service_charge_bp?: number | null;
          }[];
        }>(`/orders/${hit.id}`);
        const lines = full.lines.map((l) => ({
          variantId: l.variant_id,
          giftCardCode: l.gift_card_code ?? null,
          name: l.name,
          qty: Number(l.qty),
          unitPrice: l.unit_price,
          discountBp: l.discount_bp,
          promoDiscount: l.promo_discount ?? 0,
          promotionId: l.promotion_id ?? null,
          taxId: l.tax_id,
          serviceChargeBp: l.service_charge_bp ?? null,
        }));
        setSale({
          id: full.id,
          number: full.number,
          orderDiscountBp: full.order_discount_bp ?? 0,
          lines,
          customerId: full.customer_id ?? null,
          paidInPoints: paidInPoints(full.payments ?? []),
        });
        setPicked(Object.fromEntries(lines.map((l, i) => [i, l.giftCardCode ? 0 : l.qty])));
      } catch {
        setError(t("This sale is from another till; connect to the internet to refund it"));
      }
      return;
    }
    setSale({
      id: hit.id,
      number: hit.number,
      orderDiscountBp: hit.orderDiscountBp ?? 0,
      lines: hit.lines.map((l) => ({ ...l, discountBp: l.discountBp ?? 0, promoDiscount: l.promoDiscount ?? 0, promotionId: l.promotionId ?? null })),
      customerId: hit.customerId ?? null,
      paidInPoints: paidInPoints(hit.payments),
    });
    setPicked(Object.fromEntries(hit.lines.map((l, i) => [i, l.giftCardCode ? 0 : l.qty])));
  };

  const start = async () => {
    if (!sale) return;
    const products = new Map((await db.products.toArray()).map((p) => [p.id, p]));
    const variants = new Map((await db.variants.toArray()).map((v) => [v.id, v]));
    const lines: CartLine[] = sale.lines
      .map((l, i) => ({ l, qty: picked[i] ?? 0 }))
      .filter(({ l, qty }) => qty > 0 && l.variantId)
      .map(({ l, qty }) => {
        const v = variants.get(l.variantId!);
        const uom = (v && products.get(v.productId)?.uom) ?? "unit";
        // Items come back at what was paid: their share of any promotion comes back with them.
        const promoDiscount = l.promoDiscount ? -Math.round((l.promoDiscount * qty) / l.qty) : 0;
        return {
          id: crypto.randomUUID(),
          variantId: l.variantId,
          name: l.name,
          unitPrice: l.unitPrice,
          qty: -qty,
          discountBp: l.discountBp,
          promoDiscount,
          promotionId: l.promotionId,
          taxId: l.taxId,
          uom,
        };
      });
    if (!lines.length) return setError(t("Pick at least one item to return"));
    // The refund belongs to the sale's customer, so points and store credit go back to them.
    let customer: CartCustomer | null = null;
    if (sale.customerId) {
      try {
        const c = await request<{ id: string; name: string; phone: string | null; priceListId?: string | null; points?: number }>(
          `/customers/${sale.customerId}`,
        );
        customer = { id: c.id, name: c.name, phone: c.phone, priceListId: c.priceListId ?? null, points: c.points };
      } catch {
        // Offline: the refund still carries the customer id, just not their name.
      }
    }
    // The service charge the sale had comes back in proportion to the goods returned.
    const charge = sale.lines.find((l) => l.serviceChargeBp);
    // The sale's own discount on the whole bill applies to what comes back too.
    onStart({
      ...emptyCart(),
      lines,
      orderDiscountBp: sale.orderDiscountBp,
      refundOfOrderId: sale.id,
      refundOfNumber: sale.number,
      customerId: sale.customerId,
      customer,
      refundPointsRoom: sale.paidInPoints,
      ...(charge ? { serviceChargeBp: charge.serviceChargeBp!, serviceChargeTaxId: charge.taxId } : {}),
    });
  };

  return (
    <Modal onClose={onCancel} wide label={t("Refund")}>
      <h2>{t("Refund")}</h2>
      {!sale ? (
        <form onSubmit={lookup}>
          <label htmlFor="rnum">{t("Receipt number")}</label>
          <input id="rnum" value={number} onChange={(e) => setNumber(e.target.value.toUpperCase())} placeholder="DXB1-R1-0001-0001" autoFocus />
          {error && (
          <p className="error" role="alert">
            <Icon name="alert" size={18} />
            {error}
          </p>
        )}
          <div className="actions">
            <button type="button" className="btn ghost" onClick={onCancel}>
              {t("Cancel")}
            </button>
            <button className="btn primary" disabled={!number.trim()}>
              {t("Find sale")}
            </button>
          </div>
        </form>
      ) : (
        <>
          <p className="muted">{t("Sale {number}. Choose how many of each item come back.", { number: sale.number })}</p>
          <table className="refund-table">
            <thead>
              <tr>
                <th>{t("Item")}</th>
                <th className="num">{t("Sold")}</th>
                <th className="num">{t("Price")}</th>
                <th className="num">{t("Return")}</th>
              </tr>
            </thead>
            <tbody>
              {sale.lines.map((l, i) => l.serviceChargeBp ? null : (
                <tr key={i}>
                  <td>
                    {l.name}
                    {l.giftCardCode && <small className="muted block">{t("Gift cards are not refunded: the balance stays on the card.")}</small>}
                  </td>
                  <td className="num">{l.qty}</td>
                  <td className="num">{money(l.unitPrice)}</td>
                  <td className="num">
                    <input
                      aria-label={t("Return quantity for {name}", { name: l.name })}
                      inputMode="decimal"
                      value={picked[i] ?? 0}
                      disabled={!!l.giftCardCode}
                      onChange={(e) => setPicked({ ...picked, [i]: Math.min(l.qty, Math.max(0, Number(e.target.value) || 0)) })}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {error && (
          <p className="error" role="alert">
            <Icon name="alert" size={18} />
            {error}
          </p>
        )}
          <div className="actions">
            <button type="button" className="btn ghost" onClick={onCancel}>
              {t("Cancel")}
            </button>
            <button type="button" className="btn primary" onClick={start}>
              {t("Start refund")}
            </button>
          </div>
        </>
      )}
    </Modal>
  );
}

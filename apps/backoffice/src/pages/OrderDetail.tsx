import { Fragment } from "react";
import { EInvoicePanel } from "../components/EInvoicePanel.js";
import { Icon } from "../components/Icon.js";
import { ErrorState, SkeletonRows } from "../components/States.js";
import { api } from "../lib/api.js";
import { aed, bp, dateTime, money, qty } from "../lib/format.js";
import { useLoad } from "../lib/useLoad.js";

interface Bill {
  id: string;
  number: string;
  createdAt: string;
  syncedAt: string;
  amountTotal: number;
  discountTotal: number;
  subtotalNet: number;
  taxTotal: number;
  total: number;
  cashRounding: number;
  /** Given to staff with the bill, on top of the total and outside VAT. */
  tip?: number;
  tipStaffName?: string | null;
  totalsMismatch: boolean;
  pointsEarned?: number;
  storeName: string;
  registerName: string;
  cashierName: string;
  customerName: string | null;
  customerPhone: string | null;
  refundOfId: string | null;
  refundOfNumber: string | null;
  refunds: { id: string; number: string; total: number }[];
  lines: {
    lineNo: number;
    name: string;
    qty: string;
    unitPrice: number;
    discountBp: number;
    discount: number;
    taxRateBp: number | null;
    gross: number;
    note: string | null;
    giftCardCode?: string | null;
    serviceChargeBp?: number | null;
  }[];
  payments: {
    kind: string;
    name: string;
    amount: number;
    tendered: number | null;
    change: number;
    reference: string | null;
    points?: number | null;
    giftCardCode?: string | null;
    giftCardId?: string | null;
  }[];
  promotions: { promotionId: string; name: string; code: string | null; amount: number }[];
}

export function OrderDetail({ id }: { id: string }) {
  const { data: b, error, reload } = useLoad(() => api<Bill>(`/orders/${id}`), [id]);

  return (
    <div className="page narrow-page">
      <a href="#/sales" className="back-link">
        <Icon name="arrowLeft" /> All sales
      </a>
      {error ? (
        <ErrorState message={error} onRetry={reload} />
      ) : !b ? (
        <SkeletonRows rows={5} />
      ) : (
        <>
          <header className="page-head">
            <div>
              <h1 className="num">
                {b.refundOfId ? "Refund " : "Bill "}
                {b.number}
              </h1>
              <p className="muted">
                {dateTime(b.createdAt)} · {b.storeName}, {b.registerName} · {b.cashierName}
              </p>
            </div>
            <p className={b.total < 0 ? "bill-total bad num" : "bill-total num"}>{aed(b.total)}</p>
          </header>

          {b.refundOfId && (
            <p className="notice">
              <Icon name="refund" /> Refund for bill{" "}
              <a className="link num" href={`#/sales/${b.refundOfId}`}>
                {b.refundOfNumber}
              </a>
            </p>
          )}
          {b.refunds.length > 0 && (
            <p className="notice warn">
              <Icon name="refund" />
              <span>
                Partly or fully refunded:{" "}
                {b.refunds.map((r, i) => (
                  <span key={r.id}>
                    {i > 0 && ", "}
                    <a className="link num" href={`#/sales/${r.id}`}>
                      {r.number}
                    </a>{" "}
                    ({aed(r.total)})
                  </span>
                ))}
              </span>
            </p>
          )}
          {b.totalsMismatch && (
            <p className="notice warn">
              <Icon name="alert" /> The till showed a different total from the server's check. The server's numbers are shown here.
            </p>
          )}

          <section className="panel" aria-labelledby="h-items">
            <h2 id="h-items">Items</h2>
            <div className="table-wrap flat">
              <table className="table">
                <thead>
                  <tr>
                    <th scope="col">Item</th>
                    <th scope="col" className="num">Qty</th>
                    <th scope="col" className="num hide-xs">Price</th>
                    <th scope="col" className="num">Amount</th>
                  </tr>
                </thead>
                <tbody>
                  {b.lines.map((l) => (
                    <tr key={l.lineNo}>
                      <td>
                        <span className="cell-main">{l.name}</span>
                        {l.serviceChargeBp && <span className="cell-sub">{bp(l.serviceChargeBp)} of the bill</span>}
                        {l.giftCardCode && <span className="cell-sub tnum">Card {l.giftCardCode} · outside the scope of VAT</span>}
                        {l.discount > 0 && (
                          <span className="cell-sub">
                            Discount {l.discountBp ? bp(l.discountBp) : ""} −{money(l.discount)}
                          </span>
                        )}
                        {l.note && <span className="cell-sub">{l.note}</span>}
                      </td>
                      <td className="num">{l.serviceChargeBp ? "" : qty(l.qty)}</td>
                      <td className="num hide-xs">{l.serviceChargeBp ? "" : money(l.unitPrice)}</td>
                      <td className="num strong">{money(l.gross)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <dl className="totals">
              {(b.promotions ?? []).map((p) => (
                <Fragment key={p.promotionId}>
                  <dt>
                    {p.name}
                    {p.code && <span className="badge code">{p.code}</span>}
                  </dt>
                  <dd className="num">−{money(p.amount)}</dd>
                </Fragment>
              ))}
              {b.discountTotal !== 0 && (
                <>
                  <dt>{b.promotions?.length ? "All discounts" : "Discounts"}</dt>
                  <dd className="num">−{money(Math.abs(b.discountTotal))}</dd>
                </>
              )}
              <dt>Before VAT</dt>
              <dd className="num">{money(b.subtotalNet)}</dd>
              <dt>VAT</dt>
              <dd className="num">{money(b.taxTotal)}</dd>
              <dt className="grand">Total</dt>
              <dd className="num grand">{aed(b.total)}</dd>
              {!!b.tip && (
                <>
                  <dt>Tip{b.tipStaffName ? ` for ${b.tipStaffName}` : ""}</dt>
                  <dd className="num">{money(b.tip)}</dd>
                </>
              )}
            </dl>
          </section>

          <section className="panel" aria-labelledby="h-pay">
            <h2 id="h-pay">Payment</h2>
            <ul className="pay-list">
              {b.payments.map((p, i) => (
                <li key={i}>
                  <Icon name={p.kind === "cash" ? "cash" : p.kind === "gift_card" ? "gift" : p.kind === "points" ? "star" : "card"} />
                  <span className="cell-main">{p.name}</span>
                  <span className="num strong">{aed(p.amount)}</span>
                  {p.tendered != null && p.tendered !== p.amount && (
                    <span className="cell-sub">
                      Given {money(p.tendered)} · change {money(p.change)}
                    </span>
                  )}
                  {p.reference && <span className="cell-sub">Ref {p.reference}</span>}
                  {p.giftCardCode && (
                    <a className="cell-sub row-link tnum" href={`#/loyalty/cards/${p.giftCardId}`}>
                      Card {p.giftCardCode}
                    </a>
                  )}
                  {!!p.points && <span className="cell-sub">{p.points.toLocaleString("en-AE")} points</span>}
                </li>
              ))}
              {b.cashRounding !== 0 && (
                <li className="muted small">Cash rounding {money(b.cashRounding)}</li>
              )}
            </ul>
            {b.customerName && (
              <p className="muted">
                Customer: {b.customerName}
                {b.customerPhone ? ` · ${b.customerPhone}` : ""}
                {b.pointsEarned ? ` · earned ${b.pointsEarned.toLocaleString("en-AE")} points` : ""}
              </p>
            )}
          </section>

          <EInvoicePanel orderId={b.id} number={b.number} />
        </>
      )}
    </div>
  );
}

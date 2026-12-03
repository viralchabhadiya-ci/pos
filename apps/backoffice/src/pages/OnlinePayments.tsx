import { useEffect, useState, type FormEvent } from "react";
import { Field } from "../components/Field.js";
import { Icon } from "../components/Icon.js";
import { EmptyState, ErrorState, SkeletonRows } from "../components/States.js";
import { useToast } from "../components/Toast.js";
import { api, errorText } from "../lib/api.js";
import { dateTime, money, tryParseMoney } from "../lib/format.js";
import type { Me } from "../lib/types.js";
import { useLoad } from "../lib/useLoad.js";

interface Provider {
  id: "tabby" | "tamara" | "link";
  label: string;
  kind: "bnpl" | "pay_link";
  instalments: number;
  enabled: boolean;
  mode: "test" | "live";
}
interface Settings {
  linkMinutes: number;
  bnplMin: number;
  bnplMax: number;
}
interface Link {
  id: string;
  provider: string;
  providerLabel: string;
  kind: "sale" | "refund";
  amount: number;
  status: "pending" | "paid" | "declined" | "expired" | "cancelled" | "failed";
  message: string | null;
  storeName: string;
  cashierName: string | null;
  createdAt: string;
  billId: string | null;
  billNumber: string | null;
  refunded: number;
  problem: boolean;
  resolvedAt: string | null;
}

const ABOUT: Record<Provider["id"], string> = {
  tabby: "Buy now, pay later in 4 interest-free payments. The store is paid in full by Tabby.",
  tamara: "Buy now, pay later in 3 interest-free payments. The store is paid in full by Tamara.",
  link: "A card payment page the customer opens on their phone: Visa, Mastercard, Apple Pay and Google Pay.",
};
const STATUS: Record<Link["status"], { label: string; tone: string }> = {
  pending: { label: "Waiting", tone: "warn" },
  paid: { label: "Paid", tone: "good" },
  declined: { label: "Declined", tone: "" },
  expired: { label: "Expired", tone: "" },
  cancelled: { label: "Cancelled", tone: "" },
  failed: { label: "Failed", tone: "bad" },
};

/** Tabby, Tamara and card payment links: which the tills offer, their limits, and every payment made with them. */
export function OnlinePayments({ me }: { me: Me }) {
  const owner = me.user.role === "owner";
  const data = useLoad(() => api<{ settings: Settings; providers: Provider[] }>("/online-payments"), []);

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>Online payments</h1>
          <p className="muted">
            Customers pay on their own phone at the till: with Tabby or Tamara in instalments, or by card through a payment link. The till shows a QR code (on the customer screen too) or
            texts the link, and finishes the sale when the payment comes in.
          </p>
        </div>
      </header>
      {data.error ? (
        <ErrorState message={data.error} onRetry={data.reload} />
      ) : !data.data ? (
        <SkeletonRows rows={4} />
      ) : (
        <>
          {data.data.providers.some((p) => p.mode === "test") && (
            <p className="notice warn">
              <Icon name="alert" /> Test mode: the payment page is a test checkout and no real money moves. Ask us to connect your Tabby, Tamara or payment gateway merchant account before
              taking real payments.
            </p>
          )}
          <SettingsForm key={JSON.stringify(data.data)} providers={data.data.providers} settings={data.data.settings} owner={owner} onSaved={data.reload} />
        </>
      )}
      <Payments owner={owner} multiStore={me.stores.length > 1} />
    </div>
  );
}

function SettingsForm({ providers, settings, owner, onSaved }: { providers: Provider[]; settings: Settings; owner: boolean; onSaved: () => void }) {
  const toast = useToast();
  const [enabled, setEnabled] = useState(() => Object.fromEntries(providers.map((p) => [p.id, p.enabled])) as Record<Provider["id"], boolean>);
  const [minutes, setMinutes] = useState(String(settings.linkMinutes));
  const [min, setMin] = useState(money(settings.bnplMin));
  const [max, setMax] = useState(money(settings.bnplMax));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const save = async (e: FormEvent) => {
    e.preventDefault();
    const m = Number(minutes);
    const lo = tryParseMoney(min);
    const hi = tryParseMoney(max);
    const found: Record<string, string> = {};
    if (!Number.isInteger(m) || m < 5 || m > 1440) found.minutes = "Enter between 5 and 1440 minutes";
    if (lo === null || lo < 0) found.min = "Enter an amount like 100.00";
    if (hi === null || hi < 0) found.max = "Enter an amount like 5000.00";
    else if (lo !== null && hi < lo) found.max = "The largest bill must be at least the smallest";
    setErrors(found);
    if (Object.keys(found).length) {
      document.getElementById(`op-${Object.keys(found)[0]}`)?.focus();
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api("/online-payments", { method: "PUT", body: { linkMinutes: m, bnplMin: lo, bnplMax: hi, enabled } });
      toast("Online payments saved. Tills get the change at their next sync.");
      onSaved();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={save} noValidate>
      <section className="panel" aria-labelledby="op-providers">
        <div className="panel-head">
          <h2 id="op-providers">Ways to pay</h2>
        </div>
        {!owner && <p className="muted small">Only the owner can change these.</p>}
        <ul className="op-providers">
          {providers.map((p) => (
            <li key={p.id}>
              <label className="switch">
                <input type="checkbox" checked={enabled[p.id]} disabled={!owner} onChange={(e) => setEnabled({ ...enabled, [p.id]: e.target.checked })} />
                <span>
                  <strong>{p.label}</strong>
                  <span className="cell-sub">{ABOUT[p.id]}</span>
                </span>
              </label>
              <span className={`badge ${enabled[p.id] ? "good" : ""}`}>{enabled[p.id] ? "On at the tills" : "Off"}</span>
            </li>
          ))}
        </ul>
      </section>
      <section className="panel" aria-labelledby="op-rules">
        <div className="panel-head">
          <h2 id="op-rules">Rules</h2>
        </div>
        <div className="form-grid">
          <Field id="op-minutes" label="A link stays open for (minutes)" hint="After this the customer can no longer pay it." error={errors.minutes}>
            {(p) => <input {...p} inputMode="numeric" value={minutes} onChange={(e) => setMinutes(e.target.value)} disabled={!owner} />}
          </Field>
          <Field id="op-min" label="Smallest bill for Tabby and Tamara (AED)" error={errors.min}>
            {(p) => <input {...p} inputMode="decimal" value={min} onChange={(e) => setMin(e.target.value)} disabled={!owner} />}
          </Field>
          <Field id="op-max" label="Largest bill for Tabby and Tamara (AED)" hint="Use the limits in your Tabby and Tamara agreements." error={errors.max}>
            {(p) => <input {...p} inputMode="decimal" value={max} onChange={(e) => setMax(e.target.value)} disabled={!owner} />}
          </Field>
        </div>
        {error && (
          <p className="form-error" role="alert">
            <Icon name="alert" /> {error}
          </p>
        )}
        {owner && (
          <div className="dialog-actions">
            <button type="submit" className="btn primary" disabled={busy}>
              {busy ? "Saving…" : "Save"}
            </button>
          </div>
        )}
      </section>
    </form>
  );
}

function Payments({ owner, multiStore }: { owner: boolean; multiStore: boolean }) {
  const toast = useToast();
  const [filter, setFilter] = useState<"all" | "paid" | "problem">("all");
  const list = useLoad(() => api<{ links: Link[]; count: number; problems: number }>(`/pay-links?status=${filter}&limit=50`), [filter]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setError(null), [filter]);

  const run = async (id: string, fn: () => Promise<unknown>, done: string) => {
    setBusy(id);
    setError(null);
    try {
      await fn();
      toast(done);
      void list.reload();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="panel" aria-labelledby="op-payments">
      <div className="panel-head wrap">
        <h2 id="op-payments">Payments</h2>
        <div className="chips" role="group" aria-label="Show">
          <button type="button" className="chip" aria-pressed={filter === "all"} onClick={() => setFilter("all")}>
            Latest
          </button>
          <button type="button" className="chip" aria-pressed={filter === "paid"} onClick={() => setFilter("paid")}>
            Paid
          </button>
          <button type="button" className="chip" aria-pressed={filter === "problem"} onClick={() => setFilter("problem")}>
            Needs a look{list.data?.problems ? ` (${list.data.problems})` : ""}
          </button>
        </div>
      </div>
      {filter === "problem" && (
        <p className="muted small">
          Payments the customer made more than 10 minutes ago that are on no bill, because the sale was not finished. Give the money back, or mark it sorted if the sale was rung up
          another way.
        </p>
      )}
      {error && (
        <p className="form-error" role="alert">
          <Icon name="alert" /> {error}
        </p>
      )}
      {list.error ? (
        <ErrorState message={list.error} onRetry={list.reload} />
      ) : !list.data ? (
        <SkeletonRows rows={3} />
      ) : list.data.count === 0 ? (
        <EmptyState icon="card" title={filter === "problem" ? "Nothing needs a look" : "No payments yet"}>
          {filter === "all" ? "Payments made with Tabby, Tamara or a payment link at the tills show here." : null}
        </EmptyState>
      ) : (
        <div className="table-wrap">
          <table className="table op-table">
            <caption className="sr-only">Online payments</caption>
            <thead>
              <tr>
                <th scope="col">Payment</th>
                <th scope="col" className="hide-sm">
                  Bill
                </th>
                <th scope="col">Status</th>
                <th scope="col" className="num">
                  AED
                </th>
                {filter === "problem" && (
                  <th scope="col">
                    <span className="sr-only">Actions</span>
                  </th>
                )}
              </tr>
            </thead>
            <tbody>
              {list.data.links.map((l) => (
                <tr key={l.id}>
                  <td>
                    <span className="cell-main">
                      {l.providerLabel}
                      {l.kind === "refund" ? " refund" : ""}
                    </span>
                    <span className="cell-sub">{[dateTime(l.createdAt), multiStore ? l.storeName : null, l.cashierName].filter(Boolean).join(" · ")}</span>
                  </td>
                  <td className="hide-sm">
                    {l.billId ? (
                      <a className="row-link" href={`#/sales/${l.billId}`}>
                        {l.billNumber}
                      </a>
                    ) : (
                      <span className="muted">{l.status === "paid" ? "Not on a bill" : "—"}</span>
                    )}
                  </td>
                  <td>
                    <span className={`badge ${STATUS[l.status].tone}`}>{STATUS[l.status].label}</span>
                    {l.refunded > 0 && <span className="cell-sub">{money(l.refunded)} refunded</span>}
                    {l.problem && <span className="cell-sub warn-text">Needs a look</span>}
                    {l.resolvedAt && <span className="cell-sub">Marked sorted</span>}
                  </td>
                  <td className={l.kind === "refund" ? "num strong bad" : "num strong"}>{money(l.kind === "refund" ? -l.amount : l.amount)}</td>
                  {filter === "problem" && (
                    <td className="actions">
                      <div className="row-actions wrap">
                        <button
                          type="button"
                          className="btn ghost sm"
                          disabled={busy === l.id}
                          onClick={() => void run(l.id, () => api(`/pay-links/${l.id}/resolve`, { method: "POST", body: {} }), "Marked as sorted")}
                        >
                          <Icon name="check" size={18} /> Mark sorted
                        </button>
                        {owner && l.kind === "sale" && (
                          <button
                            type="button"
                            className="btn sm"
                            disabled={busy === l.id}
                            onClick={() =>
                              void run(
                                l.id,
                                async () => {
                                  const r = await api<{ status: string; message: string | null }>(`/pay-links/${l.id}/refund`, { method: "POST", body: { id: crypto.randomUUID() } });
                                  if (r.status !== "paid") throw new Error(r.message ?? `${l.providerLabel} did not take the refund. Try again later.`);
                                },
                                `Money sent back to the customer's ${l.providerLabel}`,
                              )
                            }
                          >
                            <Icon name="refund" size={18} /> Give money back
                          </button>
                        )}
                      </div>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

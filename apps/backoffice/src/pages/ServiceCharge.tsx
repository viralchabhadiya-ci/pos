import { useState, type FormEvent } from "react";
import { Field } from "../components/Field.js";
import { Icon } from "../components/Icon.js";
import { EmptyState, ErrorState, SkeletonRows } from "../components/States.js";
import { useToast } from "../components/Toast.js";
import { api, errorText } from "../lib/api.js";
import { aed, dayLabel, money } from "../lib/format.js";
import type { Me } from "../lib/types.js";
import { useLoad } from "../lib/useLoad.js";

interface StoreSetting {
  id: string;
  code: string;
  name: string;
  /** 1000 = 10%. */
  serviceChargeBp: number;
  scope: "dine_in" | "all";
  taxId: string | null;
  tipsEnabled: boolean;
  tipPresets: number[];
}
interface Tax {
  id: string;
  name: string;
  rateBp: number;
}
interface TipsReport {
  staff: { id: string; name: string; bills: number; tips: number }[];
  days: { day: string; tips: number; bills: number }[];
  total: number;
  bills: number;
}

const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dubai" }).format(new Date());
const daysAgo = (n: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dubai" }).format(new Date(Date.now() - n * 86_400_000));

/** "10" or "12.5" as typed by a person, to basis points; null when it is not a percentage. */
const pctToBp = (text: string): number | null => {
  const n = Number(text.trim().replace("%", ""));
  return text.trim() !== "" && Number.isFinite(n) ? Math.round(n * 100) : null;
};
const bpToPct = (bp: number) => String(bp / 100);

/** A restaurant's service charge and tips, per store, and what each member of staff was tipped. */
export function ServiceCharge({ me }: { me: Me }) {
  const owner = me.user.role === "owner";
  const data = useLoad(() => api<{ stores: StoreSetting[]; taxes: Tax[] }>("/service-charge"), []);
  return (
    <>
      {data.error ? (
        <ErrorState message={data.error} onRetry={data.reload} />
      ) : !data.data ? (
        <SkeletonRows rows={3} />
      ) : (
        data.data.stores.map((s) => <StoreForm key={`${s.id}${JSON.stringify(s)}`} store={s} taxes={data.data!.taxes} owner={owner} onSaved={data.reload} />)
      )}
      <Tips me={me} />
    </>
  );
}

function StoreForm({ store, taxes, owner, onSaved }: { store: StoreSetting; taxes: Tax[]; owner: boolean; onSaved: () => void }) {
  const toast = useToast();
  const [rate, setRate] = useState(bpToPct(store.serviceChargeBp));
  const [scope, setScope] = useState(store.scope);
  const [taxId, setTaxId] = useState(store.taxId ?? "");
  const [tips, setTips] = useState(store.tipsEnabled);
  const [presets, setPresets] = useState(store.tipPresets.map(bpToPct).join(", "));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const id = (k: string) => `sc-${store.code}-${k}`;

  const save = async (e: FormEvent) => {
    e.preventDefault();
    const found: Record<string, string> = {};
    const bp = pctToBp(rate);
    if (bp === null || bp < 0 || bp > 3000) found.rate = "Enter a percentage from 0 to 30";
    const list = presets
      .split(/[,\s]+/)
      .filter(Boolean)
      .map(pctToBp);
    if (list.some((p) => p === null || p < 100 || p > 5000) || list.length > 4) found.presets = "Up to 4 percentages between 1 and 50, like 5, 10, 15";
    if (bp && !taxId) found.tax = "Choose the VAT that goes on the service charge";
    setErrors(found);
    if (Object.keys(found).length) {
      document.getElementById(id(Object.keys(found)[0]!))?.focus();
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api(`/service-charge/${store.id}`, {
        method: "PUT",
        body: { serviceChargeBp: bp, scope, taxId: taxId || null, tipsEnabled: tips, tipPresets: list },
      });
      toast(`${store.name} saved. Its tills get the change at their next sync.`);
      onSaved();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const on = (pctToBp(rate) ?? 0) > 0;
  return (
    <form onSubmit={save} noValidate>
      <section className="panel" aria-labelledby={id("title")}>
        <div className="panel-head">
          <h2 id={id("title")}>{store.name}</h2>
          <span className={`badge ${store.serviceChargeBp ? "good" : ""}`}>{store.serviceChargeBp ? `Service charge ${bpToPct(store.serviceChargeBp)}%` : "No service charge"}</span>
        </div>
        {!owner && <p className="muted small">Only the owner can change these.</p>}
        <div className="form-grid">
          <Field id={id("rate")} label="Service charge (% of the bill)" hint="0 switches it off. It is part of your sales and carries VAT." error={errors.rate}>
            {(p) => <input {...p} inputMode="decimal" value={rate} onChange={(e) => setRate(e.target.value)} disabled={!owner} />}
          </Field>
          <Field id={id("scope")} label="Charged on" hint="A manager can take it off a bill at the till.">
            {(p) => (
              <select {...p} value={scope} onChange={(e) => setScope(e.target.value as StoreSetting["scope"])} disabled={!owner || !on}>
                <option value="dine_in">Table bills only</option>
                <option value="all">Every sale at the till</option>
              </select>
            )}
          </Field>
          <Field id={id("tax")} label="VAT on the service charge" hint="Normally the standard 5%." error={errors.tax}>
            {(p) => (
              <select {...p} value={taxId} onChange={(e) => setTaxId(e.target.value)} disabled={!owner || !on}>
                <option value="">Choose…</option>
                {taxes.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name} ({t.rateBp / 100}%)
                  </option>
                ))}
              </select>
            )}
          </Field>
        </div>
        <label className="switch">
          <input type="checkbox" checked={tips} disabled={!owner} onChange={(e) => setTips(e.target.checked)} />
          <span>
            <strong>Ask for a tip at payment</strong>
            <span className="cell-sub">Tips are paid to the staff, outside your sales and VAT.</span>
          </span>
        </label>
        <div className="form-grid">
          <Field id={id("presets")} label="Tip buttons (% of the bill)" hint="Up to 4, like 5, 10, 15." error={errors.presets}>
            {(p) => <input {...p} inputMode="decimal" value={presets} onChange={(e) => setPresets(e.target.value)} disabled={!owner || !tips} />}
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

function Tips({ me }: { me: Me }) {
  const [range, setRange] = useState({ from: daysAgo(6), to: today() });
  const [storeId, setStoreId] = useState("");
  const qs = `from=${range.from}&to=${range.to}${storeId ? `&storeId=${storeId}` : ""}`;
  const data = useLoad(() => api<TipsReport>(`/tips?${qs}`), [qs]);
  const r = data.data;
  return (
    <section className="panel" aria-labelledby="tips-title">
      <div className="panel-head wrap">
        <h2 id="tips-title">Tips by staff</h2>
        <div className="row-actions wrap">
          {me.stores.length > 1 && (
            <label className="inline-label">
              <span>Store</span>
              <select value={storeId} onChange={(e) => setStoreId(e.target.value)}>
                <option value="">All stores</option>
                {me.stores.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label className="inline-label">
            <span>From</span>
            <input type="date" value={range.from} max={range.to} onChange={(e) => e.target.value && setRange({ ...range, from: e.target.value })} />
          </label>
          <label className="inline-label">
            <span>To</span>
            <input type="date" value={range.to} min={range.from} onChange={(e) => e.target.value && setRange({ ...range, to: e.target.value })} />
          </label>
        </div>
      </div>
      <p className="muted small">What guests tipped on their bills, to pay out to staff. Tips on cards and payment links were never in the drawer: pay them from the business account.</p>
      {data.error ? (
        <ErrorState message={data.error} onRetry={data.reload} />
      ) : !r ? (
        <SkeletonRows rows={3} />
      ) : r.staff.length === 0 ? (
        <EmptyState icon="gift" title="No tips in these dates">
          <p className="muted">Tips appear here once the tills take them.</p>
        </EmptyState>
      ) : (
        <>
          <p>
            <strong>{aed(r.total)}</strong> in tips on {r.bills} {r.bills === 1 ? "bill" : "bills"}
          </p>
          <div className="table-wrap">
            <table className="table op-table">
              <thead>
                <tr>
                  <th>Staff</th>
                  <th className="num">Bills</th>
                  <th className="num">Tips (AED)</th>
                </tr>
              </thead>
              <tbody>
                {r.staff.map((s) => (
                  <tr key={s.id}>
                    <td>{s.name}</td>
                    <td className="num">{s.bills}</td>
                    <td className="num">{money(s.tips)}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <th>Total</th>
                  <th className="num">{r.bills}</th>
                  <th className="num">{money(r.total)}</th>
                </tr>
              </tfoot>
            </table>
          </div>
          {r.days.length > 1 && (
            <details>
              <summary>By day</summary>
              <div className="table-wrap">
                <table className="table op-table">
                  <thead>
                    <tr>
                      <th>Day</th>
                      <th className="num">Bills</th>
                      <th className="num">Tips (AED)</th>
                    </tr>
                  </thead>
                  <tbody>
                    {r.days.map((d) => (
                      <tr key={d.day}>
                        <td>{dayLabel(d.day)}</td>
                        <td className="num">{d.bills}</td>
                        <td className="num">{money(d.tips)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </details>
          )}
        </>
      )}
    </section>
  );
}

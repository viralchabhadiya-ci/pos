import { useMemo, useState, type FormEvent } from "react";
import { Field } from "../components/Field.js";
import { Icon } from "../components/Icon.js";
import { Modal } from "../components/Modal.js";
import { EmptyState, ErrorState, SkeletonRows } from "../components/States.js";
import { useToast } from "../components/Toast.js";
import { api, errorText } from "../lib/api.js";
import { ago } from "../lib/format.js";
import type { Me } from "../lib/types.js";
import { useLoad } from "../lib/useLoad.js";

interface Station {
  id: string;
  name: string;
  nameAr: string | null;
  isDefault: boolean;
  categories: number;
  products: number;
}
interface Category {
  id: string;
  name: string;
  parentId: string | null;
  stationId: string | null;
}
interface Product {
  id: string;
  name: string;
  categoryId: string | null;
  stationId: string | null;
}
interface Screen {
  id: string;
  name: string;
  storeName: string;
  stationIds: string[] | null;
  lastSeenAt: string | null;
}
interface Data {
  stations: Station[];
  categories: Category[];
  products: Product[];
  screens: Screen[];
  unrouted: number;
}

/** Kitchen stations (grill, bar, cold ...): where each dish is made, and which screen shows which station. */
export function KitchenStations({ me }: { me: Me }) {
  const hq = me.user.storeIds === null;
  const data = useLoad(() => api<Data>("/kitchen-stations"), []);
  const d = data.data;
  return (
    <>
      <p className="muted">
        Split what the tills send to the kitchen by where it is made. Each station gets its own ticket (and printed slip), and each kitchen screen shows the stations you choose.
        Until you add a station, every kitchen screen shows every ticket.
      </p>
      {data.error ? (
        <ErrorState message={data.error} onRetry={data.reload} />
      ) : !d ? (
        <SkeletonRows rows={4} />
      ) : (
        <>
          <Stations d={d} hq={hq} onChanged={data.reload} />
          {d.stations.length > 0 && <Routing key={JSON.stringify([d.categories, d.products, d.stations.map((s) => s.id)])} d={d} hq={hq} onChanged={data.reload} />}
          <Screens d={d} onChanged={data.reload} />
        </>
      )}
    </>
  );
}

function Stations({ d, hq, onChanged }: { d: Data; hq: boolean; onChanged: () => void }) {
  const [editing, setEditing] = useState<Station | "new" | null>(null);
  return (
    <section className="panel" aria-labelledby="ks-stations">
      <div className="panel-head wrap">
        <h2 id="ks-stations">Stations</h2>
        {hq && (
          <button type="button" className="btn primary" onClick={() => setEditing("new")}>
            <Icon name="plus" /> Add a station
          </button>
        )}
      </div>
      {!hq && <p className="muted small">Only head office can change the stations.</p>}
      {d.stations.length === 0 ? (
        <EmptyState icon="table" title="No stations yet">
          <p className="muted">Add the places food is made, like Grill, Bar or Cold kitchen.</p>
        </EmptyState>
      ) : (
        <ul className="ks-list">
          {d.stations.map((s) => (
            <li key={s.id}>
              <span>
                <strong>{s.name}</strong>
                {s.nameAr && (
                  <span className="muted" dir="rtl" lang="ar">
                    {" "}
                    {s.nameAr}
                  </span>
                )}
                <span className="cell-sub">
                  {s.categories} {s.categories === 1 ? "category" : "categories"} · {s.products} {s.products === 1 ? "product" : "products"}
                </span>
              </span>
              {s.isDefault && <span className="badge good">Gets everything else</span>}
              {hq && (
                <button type="button" className="btn sm" onClick={() => setEditing(s)}>
                  Edit
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {d.stations.length > 0 && d.unrouted > 0 && (
        <p className="notice warn">
          <Icon name="alert" /> {d.unrouted} {d.unrouted === 1 ? "product has" : "products have"} no station and no station gets everything else. Their items show only on screens set to all
          stations.
        </p>
      )}
      {editing && (
        <StationDialog
          station={editing === "new" ? undefined : editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            onChanged();
          }}
        />
      )}
    </section>
  );
}

function StationDialog({ station, onClose, onSaved }: { station?: Station; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [name, setName] = useState(station?.name ?? "");
  const [nameAr, setNameAr] = useState(station?.nameAr ?? "");
  const [isDefault, setIsDefault] = useState(station?.isDefault ?? false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async (fn: () => Promise<unknown>, done: string) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      toast(done);
      onSaved();
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const body = { name: name.trim(), nameAr: nameAr.trim() || null, isDefault };
    void run(() => api(station ? `/kitchen-stations/${station.id}` : "/kitchen-stations", { method: station ? "PUT" : "POST", body }), station ? `${body.name} saved` : `${body.name} added`);
  };

  return (
    <Modal onClose={onClose} label={station ? station.name : "Add a station"}>
      <h2>{station ? station.name : "Add a station"}</h2>
      <form onSubmit={submit} noValidate>
        <div className="form-grid">
          <Field label="Name" required hint="As the cooks say it: Grill, Bar, Cold kitchen">
            {(p) => <input {...p} value={name} onChange={(e) => setName(e.target.value)} maxLength={40} autoFocus />}
          </Field>
          <Field label="Name in Arabic" hint="Shown on Arabic kitchen screens">
            {(p) => <input {...p} value={nameAr} onChange={(e) => setNameAr(e.target.value)} maxLength={40} dir="rtl" lang="ar" />}
          </Field>
        </div>
        <label className="switch">
          <input type="checkbox" checked={isDefault} onChange={(e) => setIsDefault(e.target.checked)} />
          <span>
            <strong>Gets everything else</strong>
            <span className="cell-sub">Items whose product and category are sent nowhere go to this station. Only one station can.</span>
          </span>
        </label>
        {error && (
          <p className="form-error" role="alert">
            <Icon name="alert" /> {error}
          </p>
        )}
        {confirmDelete ? (
          <div className="dialog-actions">
            <span className="muted">Delete {station?.name}? Its products go back to no station, and its screens show every station.</span>
            <span className="spacer-x" />
            <button type="button" className="btn" onClick={() => setConfirmDelete(false)}>
              Keep it
            </button>
            <button type="button" className="btn danger-solid" disabled={busy} onClick={() => void run(() => api(`/kitchen-stations/${station!.id}`, { method: "DELETE" }), `${station!.name} deleted`)}>
              Delete station
            </button>
          </div>
        ) : (
          <div className="dialog-actions">
            {station && (
              <>
                <button type="button" className="btn danger" onClick={() => setConfirmDelete(true)}>
                  Delete
                </button>
                <span className="spacer-x" />
              </>
            )}
            <button type="button" className="btn" onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className="btn primary" disabled={busy || !name.trim()}>
              {station ? "Save" : "Add station"}
            </button>
          </div>
        )}
      </form>
    </Modal>
  );
}

function Routing({ d, hq, onChanged }: { d: Data; hq: boolean; onChanged: () => void }) {
  const toast = useToast();
  // What is picked here, until Save: id to station id ("" for none).
  const [cats, setCats] = useState<Record<string, string>>(() => Object.fromEntries(d.categories.map((c) => [c.id, c.stationId ?? ""])));
  const [prods, setProds] = useState<Record<string, string>>(() => Object.fromEntries(d.products.map((p) => [p.id, p.stationId ?? ""])));
  const [search, setSearch] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const changedCats = d.categories.filter((c) => (cats[c.id] ?? "") !== (c.stationId ?? ""));
  const changedProds = d.products.filter((p) => (prods[p.id] ?? "") !== (p.stationId ?? ""));
  const dirty = changedCats.length + changedProds.length;

  const q = search.trim().toLowerCase();
  const shown = useMemo(
    () => d.products.filter((p) => (q ? p.name.toLowerCase().includes(q) : !!(prods[p.id] ?? "") || !!p.stationId)).slice(0, 40),
    [d.products, q, prods],
  );
  const catName = new Map(d.categories.map((c) => [c.id, c.name]));

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await api("/kitchen-stations/routing", {
        method: "PUT",
        body: {
          categories: changedCats.map((c) => ({ id: c.id, stationId: cats[c.id] || null })),
          products: changedProds.map((p) => ({ id: p.id, stationId: prods[p.id] || null })),
        },
      });
      toast("Stations saved. Tills get the change at their next sync.");
      onChanged();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const select = (id: string, value: string, set: (v: string) => void, none: string, label: string) => (
    <select id={id} aria-label={label} value={value} onChange={(e) => set(e.target.value)} disabled={!hq}>
      <option value="">{none}</option>
      {d.stations.map((s) => (
        <option key={s.id} value={s.id}>
          {s.name}
        </option>
      ))}
    </select>
  );

  return (
    <section className="panel" aria-labelledby="ks-routing">
      <div className="panel-head wrap">
        <h2 id="ks-routing">What goes where</h2>
        {hq && (
          <button type="button" className="btn primary" disabled={!dirty || busy} onClick={() => void save()}>
            {busy ? "Saving…" : dirty ? `Save ${dirty} ${dirty === 1 ? "change" : "changes"}` : "Save"}
          </button>
        )}
      </div>
      <h3 className="ks-sub">Categories</h3>
      <div className="table-wrap">
        <table className="table op-table">
          <thead>
            <tr>
              <th>Category</th>
              <th>Made at</th>
            </tr>
          </thead>
          <tbody>
            {d.categories.map((c) => (
              <tr key={c.id}>
                <td>{c.parentId ? `${catName.get(c.parentId) ?? ""} › ${c.name}` : c.name}</td>
                <td>{select(`ks-cat-${c.id}`, cats[c.id] ?? "", (v) => setCats({ ...cats, [c.id]: v }), "No station", `Station for ${c.name}`)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <h3 className="ks-sub">Products with their own station</h3>
      <p className="muted small">A product's own station wins over its category's. Search to give a product one.</p>
      <label className="inline-label">
        <span>Find a product</span>
        <input type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="e.g. Burger" />
      </label>
      {shown.length === 0 ? (
        <p className="muted">{q ? "No product with that name." : "No product has its own station."}</p>
      ) : (
        <div className="table-wrap">
          <table className="table op-table">
            <thead>
              <tr>
                <th>Product</th>
                <th>Made at</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((p) => (
                <tr key={p.id}>
                  <td>
                    {p.name}
                    {p.categoryId && <span className="cell-sub">{catName.get(p.categoryId)}</span>}
                  </td>
                  <td>{select(`ks-prod-${p.id}`, prods[p.id] ?? "", (v) => setProds({ ...prods, [p.id]: v }), "Its category's", `Station for ${p.name}`)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {error && (
        <p className="form-error" role="alert">
          <Icon name="alert" /> {error}
        </p>
      )}
    </section>
  );
}

function Screens({ d, onChanged }: { d: Data; onChanged: () => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const set = async (s: Screen, stationIds: string[] | null) => {
    setBusy(s.id);
    setError(null);
    try {
      await api(`/kitchen-screens/${s.id}`, { method: "PUT", body: { stationIds } });
      toast(`${s.name} saved`);
      onChanged();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="panel" aria-labelledby="ks-screens">
      <h2 id="ks-screens">Kitchen screens</h2>
      {d.screens.length === 0 ? (
        <EmptyState icon="monitor" title="No kitchen screens">
          <p className="muted">Pair one under Tills &amp; devices, then choose here what it shows.</p>
        </EmptyState>
      ) : (
        <>
          <p className="muted small">A screen shows the stations ticked. With none ticked it is the pass: it shows every station's tickets.</p>
          <ul className="ks-screens">
            {d.screens.map((s) => (
              <li key={s.id}>
                <div>
                  <strong>{s.name}</strong>
                  <span className="cell-sub">
                    {s.storeName} · {s.lastSeenAt ? `seen ${ago(s.lastSeenAt)}` : "not seen yet"}
                  </span>
                </div>
                {d.stations.length === 0 ? (
                  <span className="muted small">Shows every ticket</span>
                ) : (
                  <fieldset className="ks-picks" disabled={busy === s.id}>
                    <legend className="sr-only">Stations for {s.name}</legend>
                    {d.stations.map((st) => {
                      const on = !!s.stationIds?.includes(st.id);
                      return (
                        <label key={st.id} className="switch">
                          <input
                            type="checkbox"
                            checked={on}
                            onChange={(e) => {
                              const next = e.target.checked ? [...(s.stationIds ?? []), st.id] : (s.stationIds ?? []).filter((x) => x !== st.id);
                              void set(s, next.length ? next : null);
                            }}
                          />
                          <span>{st.name}</span>
                        </label>
                      );
                    })}
                    {!s.stationIds && <span className="badge">All stations</span>}
                  </fieldset>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
      {error && (
        <p className="form-error" role="alert">
          <Icon name="alert" /> {error}
        </p>
      )}
    </section>
  );
}

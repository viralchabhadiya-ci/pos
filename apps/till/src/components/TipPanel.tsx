import { useState } from "react";
import { aed, money, tryParseMoney } from "../lib/format.js";
import { t } from "../lib/i18n.js";
import { maxTip, presetLabel, tipFor } from "../lib/tips.js";

interface Props {
  /** The bill before the tip. */
  total: number;
  presets: number[];
  tip: number;
  staffId: string;
  staff: { id: string; name: string }[];
  /** A card or link payment already took the tip with it: it cannot change any more. */
  locked: boolean;
  onTip: (amount: number) => void;
  onStaff: (id: string) => void;
}

/** The tip step of the payment screen: percentages of the bill, an amount of the guest's own, or no tip. */
export function TipPanel({ total, presets, tip, staffId, staff, locked, onTip, onStaff }: Props) {
  const [custom, setCustom] = useState("");
  const [error, setError] = useState<string | null>(null);
  const preset = (bp: number) => {
    setCustom("");
    setError(null);
    onTip(tipFor(total, bp));
  };
  const typed = (value: string) => {
    setCustom(value);
    if (!value.trim()) {
      setError(null);
      return onTip(0);
    }
    const amount = tryParseMoney(value);
    if (amount === null || amount < 0) return setError(t("Enter an amount"));
    if (amount > maxTip(total)) {
      onTip(0);
      return setError(t("That tip is more than the bill. Check the amount."));
    }
    setError(null);
    onTip(amount);
  };
  return (
    <fieldset className="tip" disabled={locked}>
      <legend>{t("Tip for staff")}</legend>
      <div className="tip-chips" role="group" aria-label={t("Tip for staff")}>
        <button type="button" className={tip === 0 && !custom ? "chip on" : "chip"} aria-pressed={tip === 0 && !custom} onClick={() => preset(0)}>
          {t("No tip")}
        </button>
        {presets.map((bp) => {
          const amount = tipFor(total, bp);
          const on = !custom && tip === amount && amount > 0;
          return (
            <button key={bp} type="button" className={on ? "chip on" : "chip"} aria-pressed={on} onClick={() => preset(bp)}>
              <span>{presetLabel(bp)}</span>
              <small>{money(amount)}</small>
            </button>
          );
        })}
      </div>
      <div className="tip-row">
        <label htmlFor="tip-custom">{t("Other amount")}</label>
        <input id="tip-custom" inputMode="decimal" value={custom} onChange={(e) => typed(e.target.value)} placeholder="0.00" autoComplete="off" />
      </div>
      {tip > 0 && staff.length > 0 && (
        <div className="tip-row">
          <label htmlFor="tip-staff">{t("Tip goes to")}</label>
          <select id="tip-staff" value={staffId} onChange={(e) => onStaff(e.target.value)}>
            {staff.map((u) => (
              <option key={u.id} value={u.id}>
                {u.name}
              </option>
            ))}
          </select>
        </div>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {tip > 0 && !error && (
        <p className="muted small">
          {t("Bill {bill} + tip {tip}", { bill: money(total), tip: money(tip) })} = <strong>{aed(total + tip)}</strong>
        </p>
      )}
      {locked && <p className="muted small">{t("The tip is fixed once a card or link payment is taken.")}</p>}
    </fieldset>
  );
}

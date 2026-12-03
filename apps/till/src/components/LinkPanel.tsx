import { useEffect, useRef, useState } from "react";
import { OfflineError } from "../lib/api.js";
import { aed } from "../lib/format.js";
import { t } from "../lib/i18n.js";
import { cancelLink, checkLink, LINK_FINAL, refundToLink, sendLink, startLink, type PayLink } from "../lib/payLinks.js";
import { Icon } from "./Icon.js";
import { Qr } from "./Qr.js";

const POLL_MS = 2000;

interface Props {
  /** tabby, tamara or link. */
  provider: string;
  label: string;
  orderId: string;
  /** Always positive; for a refund, the amount going back. */
  amount: number;
  userId: string;
  /** For a refund: the paid link the money goes back to. */
  refundOf?: string;
  onPaid: (link: PayLink) => void;
  /** The link is shown to the customer (or no longer is), for the customer display. */
  onShow?: (link: PayLink | null) => void;
  onClose: () => void;
}

const errorText = (err: unknown) =>
  err instanceof OfflineError ? t("Payment links need the internet. Use another method.") : (err as Error).message;

/**
 * Takes one payment on the customer's own phone: the customer scans the QR code (also shown on
 * the customer display) or gets the link by SMS or WhatsApp, and pays with Tabby, Tamara or a
 * card. The till asks the server until the provider says it is paid. A refund goes straight back.
 */
export function LinkPanel({ provider, label, orderId, amount, userId, refundOf, onPaid, onShow, onClose }: Props) {
  const refund = !!refundOf;
  const [id, setId] = useState(() => crypto.randomUUID());
  const [link, setLink] = useState<PayLink | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [phone, setPhone] = useState("");
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const done = useRef(false);
  const begun = useRef<string | null>(null);

  // Open the link (or send the refund) once per attempt.
  useEffect(() => {
    if (begun.current === id) return;
    begun.current = id;
    setLink(null);
    setError(null);
    setSentTo(null);
    const go = refundOf ? refundToLink({ id, refundOf, amount, orderId, userId }) : startLink({ id, provider, amount, orderId, userId });
    go.then(setLink).catch((err) => setError(errorText(err)));
  }, [id, refundOf, amount, orderId, userId, provider]);

  const status = link?.status;
  const waiting = status === "pending";

  // Ask until the customer has paid, declined or the link ran out.
  useEffect(() => {
    if (!link || !waiting) return;
    const timer = setTimeout(async () => {
      setNow(Date.now());
      try {
        setLink(await checkLink(link.id));
      } catch {
        // No answer this time; ask again on the next round.
        setLink({ ...link });
      }
    }, POLL_MS);
    return () => clearTimeout(timer);
  }, [link, waiting]);

  useEffect(() => {
    onShow?.(waiting && link && !refund ? link : null);
  }, [waiting, link, refund, onShow]);
  useEffect(() => () => onShow?.(null), [onShow]);

  useEffect(() => {
    if (status === "paid" && link && !done.current) {
      done.current = true;
      onPaid(link);
    }
  }, [status, link, onPaid]);

  const act = async (fn: () => Promise<PayLink>) => {
    setBusy(true);
    setError(null);
    try {
      setLink(await fn());
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const send = async (channel: "sms" | "whatsapp") => {
    if (!link) return;
    if (!/^\+?[0-9 ]{7,20}$/.test(phone.trim())) return setError(t("Enter a phone number like +971 50 123 4567"));
    await act(async () => {
      const l = await sendLink(link.id, userId, phone.trim(), channel);
      setSentTo(phone.trim());
      return l;
    });
  };

  const cancel = () => (link && waiting ? act(() => cancelLink(link.id, userId)) : Promise.resolve(onClose()));

  const left = link ? Math.max(0, Date.parse(link.expiresAt) - now) : 0;
  const mins = Math.floor(left / 60_000);
  const secs = Math.floor((left % 60_000) / 1000);
  const split = link && link.instalments > 1 ? Math.ceil(link.amount / link.instalments) : null;
  const failed = !!status && LINK_FINAL.has(status) && status !== "paid";

  return (
    <div className="cardpanel linkpanel" role="dialog" aria-modal="true" aria-labelledby="lp-title">
      <p className="muted">
        <Icon name="phone" size={18} /> {t(label)}
      </p>
      <h2 id="lp-title">{t(refund ? "Refund {amount}" : "Charge {amount}", { amount: aed(amount) })}</h2>

      {waiting && link ? (
        <div className="lp-open">
          <div className="lp-qr">
            <Qr text={link.url} size={208} label={t("QR code to pay {amount} with {provider}", { amount: aed(amount), provider: t(label) })} />
            <span className="muted small" aria-live="off">
              {t("Link open for {m}:{s}", { m: String(mins), s: String(secs).padStart(2, "0") })}
            </span>
          </div>
          <div className="lp-side">
            <div className="cp-state pending" aria-live="polite">
              <span className="spinner lg" aria-hidden="true" />
              <strong>{t("Ask the customer to scan the code and pay on their phone")}</strong>
              {split && <span>{t("{n} payments of {amount}, the first one today", { n: String(link.instalments), amount: aed(split) })}</span>}
              <span>{t("The code is on the customer screen too.")}</span>
            </div>
            <form
              className="lp-send"
              onSubmit={(e) => {
                e.preventDefault();
                void send("sms");
              }}
            >
              <label htmlFor="lp-phone">{t("Or send the link to the customer's phone")}</label>
              <input id="lp-phone" type="tel" inputMode="tel" autoComplete="off" placeholder="+971 50 123 4567" value={phone} onChange={(e) => setPhone(e.target.value)} />
              <div className="lp-send-btns">
                <button type="submit" className="btn ghost" disabled={busy || !phone.trim()}>
                  <Icon name="send" /> {t("SMS")}
                </button>
                <button type="button" className="btn ghost" disabled={busy || !phone.trim()} onClick={() => void send("whatsapp")}>
                  <Icon name="send" /> {t("WhatsApp")}
                </button>
              </div>
              {sentTo && (
                <p className="muted small" role="status">
                  {t("Sent to {phone}", { phone: sentTo })}
                </p>
              )}
            </form>
          </div>
        </div>
      ) : (
        <div className={`cp-state ${status === "paid" ? "approved" : failed || (error && !link) ? "failed" : "pending"}`} aria-live="assertive">
          {error && !link ? (
            <>
              <Icon name="alert" size={32} />
              <strong>{t(refund ? "Could not send the refund" : "Could not open the payment link")}</strong>
              <span>{error}</span>
            </>
          ) : !link ? (
            <>
              <span className="spinner lg" aria-hidden="true" />
              <strong>{t(refund ? "Sending the refund…" : "Opening the payment link…")}</strong>
            </>
          ) : status === "paid" ? (
            <>
              <Icon name="check" size={32} />
              <strong>{t(refund ? "Refunded" : "Paid")}</strong>
              <span>{[t(label), link.providerRef].filter(Boolean).join(" · ")}</span>
            </>
          ) : (
            <>
              <Icon name="alert" size={32} />
              <strong>
                {t(
                  status === "declined"
                    ? "Declined"
                    : status === "expired"
                      ? "The link expired"
                      : status === "cancelled"
                        ? "Cancelled"
                        : refund
                          ? "Refund failed"
                          : "Payment failed",
                )}
              </strong>
              <span>{refund ? (link.message ?? t("Nothing was refunded.")) : t("Nothing was charged.")}</span>
            </>
          )}
        </div>
      )}

      {error && link && (
        <p className="error" role="alert">
          <Icon name="alert" size={18} />
          {error}
        </p>
      )}

      <div className="actions">
        {waiting ? (
          <>
            <button type="button" className="btn ghost" onClick={() => void act(() => checkLink(link!.id))} disabled={busy}>
              <Icon name="sync" /> {t("Check now")}
            </button>
            <button type="button" className="btn danger" onClick={() => void cancel()} disabled={busy}>
              {t("Cancel link")}
            </button>
          </>
        ) : failed || (error && !link) ? (
          <>
            <button type="button" className="btn ghost" onClick={onClose}>
              {t("Other method")}
            </button>
            {!refund && link && (
              <button type="button" className="btn primary" onClick={() => setId(crypto.randomUUID())} disabled={busy}>
                <Icon name="sync" /> {t("New link")}
              </button>
            )}
          </>
        ) : null}
      </div>
    </div>
  );
}

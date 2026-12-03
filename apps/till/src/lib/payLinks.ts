import { request } from "./api.js";

export type LinkStatus = "pending" | "paid" | "declined" | "expired" | "cancelled" | "failed";

/** A Tabby, Tamara or card payment link, as the server sees it. */
export interface PayLink {
  id: string;
  provider: string;
  providerLabel: string;
  instalments: number;
  kind: "sale" | "refund";
  amount: number;
  status: LinkStatus;
  url: string;
  providerRef: string | null;
  message: string | null;
  expiresAt: string;
  phone: string | null;
}

export const LINK_FINAL = new Set<LinkStatus>(["paid", "declined", "expired", "cancelled", "failed"]);

/**
 * Opens a link for the customer to pay on their phone. The id is made here, so pressing
 * again (or a retry after a lost answer) gives back the same link rather than a second one.
 */
export function startLink(input: { id: string; provider: string; amount: number; orderId: string; userId: string; phone?: string | null }) {
  return request<PayLink>("/pay-links", { body: { ...input, phone: input.phone || null } });
}

export const checkLink = (id: string) => request<PayLink>(`/pay-links/${id}`);

export const cancelLink = (id: string, userId: string) => request<PayLink>(`/pay-links/${id}/cancel`, { method: "POST", body: { userId } });

export const sendLink = (id: string, userId: string, phone: string, channel: "sms" | "whatsapp") =>
  request<PayLink>(`/pay-links/${id}/send`, { method: "POST", body: { userId, phone, channel } });

/** Money back to the customer's Tabby, Tamara or card, for a refund. */
export const refundToLink = (input: { id: string; refundOf: string; amount: number; orderId: string; userId: string }) =>
  request<PayLink>("/pay-links/refunds", { body: input });

/** The paid link behind a sale for this provider, with what is left to refund on it. */
export async function originalLinkPayment(orderId: string, provider: string): Promise<(PayLink & { leftToRefund: number }) | null> {
  const { links } = await request<{ links: (PayLink & { leftToRefund: number })[] }>(`/pay-links/for-order/${orderId}`);
  return links.find((l) => l.provider === provider && l.leftToRefund > 0) ?? null;
}

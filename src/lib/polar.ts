import type { PlanInterval } from "./plan";

function polarBase() {
  const explicit = process.env.POLAR_API_URL?.replace(/\/$/, "");
  if (explicit) return explicit;
  if (process.env.POLAR_SERVER === "sandbox") return "https://sandbox-api.polar.sh";
  return "https://api.polar.sh";
}

/**
 * Polar API version every call is pinned to. With no Polar-Version header,
 * Polar answers with whatever version is Current, and Current moves every
 * quarter (first week of January, April, July and October). A pinned version
 * is removed about six months after it stops being Current, and a request
 * for a removed version gets 404, so move this forward before then.
 * POLAR_API_VERSION (YYYY-MM) in the environment overrides it.
 */
export const POLAR_API_VERSION_DEFAULT = "2026-10";

export function polarApiVersion(): string {
  const v = (process.env.POLAR_API_VERSION ?? "").trim();
  return /^\d{4}-\d{2}$/.test(v) ? v : POLAR_API_VERSION_DEFAULT;
}

/** fetch() for Polar's API: the same call, plus the pinned Polar-Version header. */
function polarFetch(url: string, init: RequestInit = {}): Promise<Response> {
  return fetch(url, {
    ...init,
    headers: { ...((init.headers as Record<string, string> | undefined) ?? {}), "Polar-Version": polarApiVersion() },
  });
}

function envFirst(...keys: string[]): string {
  for (const k of keys) {
    const v = (process.env[k] ?? "").trim();
    if (v) return v;
  }
  return "";
}

function polarToken() {
  return envFirst("POLAR_ACCESS_TOKEN", "POLAR_OAT");
}

export function polarProductId(interval: PlanInterval): string {
  if (interval === "year") {
    return envFirst("POLAR_PRODUCT_ID_YEARLY", "POLAR_YEARLY_PRODUCT_ID", "POLAR_PRODUCT_YEARLY");
  }
  return envFirst("POLAR_PRODUCT_ID_MONTHLY", "POLAR_MONTHLY_PRODUCT_ID", "POLAR_PRODUCT_MONTHLY", "POLAR_PRODUCT_ID");
}

/** First-invoice launch discount. Monthly only. Yearly is always $69. */
export function polarDiscountId(interval: PlanInterval): string {
  if (interval === "year") {
    // Do not fall back to the shared POLAR_DISCOUNT_ID — that 20% off would make yearly $60.
    return envFirst("POLAR_DISCOUNT_ID_YEARLY", "POLAR_YEARLY_DISCOUNT_ID");
  }
  return envFirst("POLAR_DISCOUNT_ID_MONTHLY", "POLAR_MONTHLY_DISCOUNT_ID", "POLAR_DISCOUNT_ID");
}

/** 50% off one monthly invoice for a paid invite. Never applied to yearly. */
export function polarReferralDiscountId(): string {
  return envFirst("POLAR_DISCOUNT_ID_REFERRAL", "POLAR_REFERRAL_DISCOUNT_ID");
}

export const REFERRAL_DISCOUNT_NAME = "Stomp Lab invite 50% month";
export const REFERRAL_DISCOUNT_CODE = "FRIEND50";

export function polarSetup() {
  const token = Boolean(polarToken());
  const monthly = Boolean(polarProductId("month"));
  const yearly = Boolean(polarProductId("year"));
  const referral = Boolean(polarReferralDiscountId());
  const webhook = Boolean((process.env.POLAR_WEBHOOK_SECRET ?? "").trim());
  // Checkout needs the token and at least one product. Admin lists each so a
  // missing monthly id does not look like "products are gone."
  return { token, monthly, yearly, referral, webhook, ready: token && (monthly || yearly) };
}

export function polarConfigured() {
  return polarSetup().ready;
}

export type PolarAdminPurchase = {
  created_at: string;
  email: string;
  user_id: string;
  polar_order_id: string;
  polar_checkout_id: string;
  amount_cents: number;
};

export type PolarAdminStats = {
  source: "polar" | "none";
  revenueCents: number;
  subscribedCount: number;
  mrrCents: number;
  purchases: PolarAdminPurchase[];
};

function polarListItems(raw: unknown): Record<string, unknown>[] {
  if (Array.isArray(raw)) {
    return raw.filter((x) => x && typeof x === "object" && !Array.isArray(x)) as Record<string, unknown>[];
  }
  if (!raw || typeof raw !== "object") return [];
  const rec = raw as Record<string, unknown>;
  if (Array.isArray(rec.items)) {
    return rec.items.filter((x) => x && typeof x === "object" && !Array.isArray(x)) as Record<string, unknown>[];
  }
  const nested = rec.result;
  if (nested && typeof nested === "object" && Array.isArray((nested as { items?: unknown }).items)) {
    return ((nested as { items: unknown[] }).items).filter(
      (x) => x && typeof x === "object" && !Array.isArray(x),
    ) as Record<string, unknown>[];
  }
  return [];
}

/** Pure parser so Admin can show Polar revenue when Postgres is down. */
export function polarAdminStatsFromLists(
  orders: unknown,
  subscriptions: unknown,
  owner: string[] = [],
): PolarAdminStats {
  const owners = new Set(owner.map((e) => String(e ?? "").trim().toLowerCase()).filter(Boolean));
  const purchases: PolarAdminPurchase[] = [];
  let revenueCents = 0;
  for (const item of polarListItems(orders)) {
    if (item.refunded === true) continue;
    const customer = asRecord(item.customer);
    const email = String(item.customer_email ?? customer.email ?? "")
      .trim()
      .toLowerCase();
    if (email && owners.has(email)) continue;
    const amount = Number(item.amount ?? item.net_amount ?? item.total_amount ?? 0) || 0;
    const status = String(item.status ?? item.paid ?? "")
      .trim()
      .toLowerCase();
    const paid = item.paid === true || status === "paid" || status === "succeeded" || polarStatusIsPaid(item);
    if (!paid || amount <= 0) continue;
    revenueCents += amount;
    purchases.push({
      created_at: String(item.created_at ?? item.createdAt ?? ""),
      email,
      user_id: String(asRecord(item.metadata).user_id ?? ""),
      polar_order_id: String(item.id ?? ""),
      polar_checkout_id: String(item.checkout_id ?? ""),
      amount_cents: amount,
    });
  }
  const subEmails = new Set<string>();
  let mrrCents = 0;
  for (const item of polarListItems(subscriptions)) {
    const customer = asRecord(item.customer);
    const email = String(item.customer_email ?? customer.email ?? "")
      .trim()
      .toLowerCase();
    if (email && owners.has(email)) continue;
    const status = String(item.status ?? "")
      .trim()
      .toLowerCase();
    if (!subscriptionStatusIsActive(status)) continue;
    if (email) subEmails.add(email);
    else subEmails.add(String(item.id ?? `anon-${subEmails.size}`));
    const amount = Number(item.amount ?? 0) || 0;
    const interval = String(item.recurring_interval ?? item.recurringInterval ?? "")
      .trim()
      .toLowerCase();
    if (interval === "year" || interval === "yearly") mrrCents += Math.round(amount / 12);
    else mrrCents += amount;
  }
  return {
    source: "polar",
    revenueCents,
    subscribedCount: subEmails.size,
    mrrCents,
    purchases: purchases.slice(0, 20),
  };
}

const EMPTY_POLAR_ADMIN: PolarAdminStats = {
  source: "none",
  revenueCents: 0,
  subscribedCount: 0,
  mrrCents: 0,
  purchases: [],
};

/** Live Polar totals for Admin when the database cannot answer. 2s cap. */
export async function fetchPolarAdminStats(owner: string[] = []): Promise<PolarAdminStats> {
  const token = polarToken();
  if (!token) return EMPTY_POLAR_ADMIN;
  const headers = { Authorization: `Bearer ${token}`, Accept: "application/json" };
  const get = async (path: string) => {
    const res = await polarFetch(`${polarBase()}${path}`, { headers });
    if (!res.ok) return null;
    return res.json();
  };
  try {
    const pair = await Promise.race([
      Promise.all([get("/v1/orders/?limit=100"), get("/v1/subscriptions/?limit=100")]),
      new Promise<null>((resolve) => {
        setTimeout(() => resolve(null), 2_000);
      }),
    ]);
    if (!pair) return EMPTY_POLAR_ADMIN;
    const [orders, subs] = pair;
    if (!orders && !subs) return EMPTY_POLAR_ADMIN;
    return polarAdminStatsFromLists(orders ?? { items: [] }, subs ?? { items: [] }, owner);
  } catch {
    return EMPTY_POLAR_ADMIN;
  }
}

/** What the player sees when checkout fails. Details go to the server log, never the screen. */
export const CHECKOUT_UNAVAILABLE = "Checkout isn't available right now. Try again in a minute.";

export function polarFriendlyError(status: number, detail: unknown): string {
  const d =
    typeof detail === "string"
      ? detail.trim()
      : Array.isArray(detail)
        ? detail.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ")
        : detail && typeof detail === "object"
          ? JSON.stringify(detail)
          : "";
  const lower = d.toLowerCase();
  console.error("[polar] request failed", status, d.slice(0, 300));
  if (/\bemail\b/.test(lower) && /required|missing|must|add an email/.test(lower)) {
    return "Polar needs the email on this account. Sign out, sign back in with the same address, then try again.";
  }
  return CHECKOUT_UNAVAILABLE;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function payloadData(payload: Record<string, unknown>): Record<string, unknown> {
  const nested = asRecord(payload.data);
  return Object.keys(nested).length ? nested : payload;
}

export function polarEventType(payload: Record<string, unknown>): string {
  return String(payload.type ?? payload.event ?? "")
    .trim()
    .toLowerCase();
}

/** Only these Polar statuses mean money actually moved. Never "confirmed" / "complete". */
export function polarStatusIsPaid(payload: Record<string, unknown> | null | undefined): boolean {
  if (!payload) return false;
  const data = payloadData(payload);
  const status = polarCheckoutStatus(data);
  return status === "succeeded" || status === "paid";
}

export function polarCheckoutStatus(payload: Record<string, unknown> | null | undefined): string {
  if (!payload) return "";
  const data = payloadData(payload);
  return String(data.status ?? data.payment_status ?? "")
    .trim()
    .toLowerCase();
}

/** Polar: payment hits "confirmed" first, then checkout.updated → "succeeded". */
export function polarCheckoutNeedsPoll(payload: Record<string, unknown> | null | undefined): boolean {
  const status = polarCheckoutStatus(payload);
  return status === "confirmed" || status === "complete" || status === "processing" || status === "open" || status === "pending";
}

/**
 * Ready to grant after a return-from-Polar: succeeded/paid, or confirmed
 * with a real order/subscription id (Polar sometimes lags the status field).
 */
export function polarCheckoutIsReady(payload: Record<string, unknown> | null | undefined): boolean {
  if (!payload) return false;
  if (polarStatusIsPaid(payload)) return true;
  const status = polarCheckoutStatus(payload);
  if (status !== "confirmed" && status !== "complete") return false;
  const order = extractOrder(payload);
  return isRealPolarOrderId(order.orderId) || isRealPolarSubscriptionId(order.subscriptionId);
}

/**
 * Checkout.created fires the moment Unlock is clicked — before anyone pays.
 * order.created is pending. Only order.paid, or a checkout whose status is
 * succeeded/paid, counts.
 */
export function polarEventIsPaid(payload: Record<string, unknown> | null | undefined): boolean {
  if (!payload) return false;
  const type = polarEventType(payload);
  if (
    type.includes("refund") ||
    type.includes("fail") ||
    type.includes("expir") ||
    type.includes("cancel")
  ) {
    return false;
  }
  if (type === "checkout.created" || type.endsWith("checkout.created")) return false;
  if (type === "order.created" || type.endsWith("order.created")) return false;
  if (type === "order.paid" || type.endsWith("order.paid")) return true;
  if (type.startsWith("checkout.") || type === "") return polarStatusIsPaid(payload);
  return false;
}

export function polarEventIsSubscriptionGrant(payload: Record<string, unknown> | null | undefined): boolean {
  if (!payload) return false;
  const type = polarEventType(payload);
  const status = String(payloadData(payload).status ?? "")
    .trim()
    .toLowerCase();
  if (type === "subscription.active" || type.endsWith("subscription.active")) return true;
  if (type === "subscription.uncanceled" || type.endsWith("subscription.uncanceled")) return true;
  if (type === "subscription.created" || type.endsWith("subscription.created")) {
    return status === "active" || status === "trialing";
  }
  if (type === "subscription.updated" || type.endsWith("subscription.updated")) {
    return status === "active" || status === "trialing";
  }
  return false;
}

export function polarEventIsSubscriptionCanceled(payload: Record<string, unknown> | null | undefined): boolean {
  if (!payload) return false;
  const type = polarEventType(payload);
  if (type === "subscription.canceled" || type.endsWith("subscription.canceled")) return true;
  if (type === "subscription.uncanceled" || type.endsWith("subscription.uncanceled")) return false;
  const data = payloadData(payload);
  const status = String(data.status ?? "").trim().toLowerCase();
  const cancelAtEnd = data.cancel_at_period_end === true || data.cancelAtPeriodEnd === true;
  if (type === "subscription.updated" || type.endsWith("subscription.updated")) {
    if (status === "canceled" || status === "cancelled") return true;
    if (cancelAtEnd && (status === "active" || status === "trialing" || status === "canceled")) return true;
  }
  return false;
}

export function polarEventIsSubscriptionRevoke(payload: Record<string, unknown> | null | undefined): boolean {
  if (!payload) return false;
  const type = polarEventType(payload);
  return type === "subscription.revoked" || type.endsWith("subscription.revoked");
}

export function isRealPolarOrderId(id: string | null | undefined): boolean {
  const v = String(id ?? "").trim();
  if (v.length < 8) return false;
  if (/^checkout[_-]/i.test(v)) return false;
  return true;
}

export function isRealPolarSubscriptionId(id: string | null | undefined): boolean {
  const v = String(id ?? "").trim();
  return v.length >= 8;
}

export function purchaseLooksPaid(raw: unknown): boolean {
  if (!raw || typeof raw !== "object") return false;
  const rec = raw as Record<string, unknown>;
  return polarEventIsPaid(rec) || polarEventIsSubscriptionGrant(rec);
}

export function subscriptionStatusIsActive(status: string | null | undefined): boolean {
  const s = String(status ?? "").trim().toLowerCase();
  // canceled = still in the paid period until Polar sends subscription.revoked
  return s === "active" || s === "trialing" || s === "canceled";
}

/**
 * Does this subscription still entitle the player to the paid plan right now?
 * active and trialing: yes. canceled: yes only until current_period_end (a
 * canceled row with no end date yet keeps access until Polar sends revoked).
 * past_due, unpaid, refunded, revoked and anything else: no.
 */
export function subscriptionGrantsAccess(opts: {
  status: string | null | undefined;
  currentPeriodEnd?: Date | string | null;
  now?: number;
}): boolean {
  const s = String(opts.status ?? "").trim().toLowerCase();
  if (s === "active" || s === "trialing") return true;
  if (s === "canceled" || s === "cancelled") {
    if (!opts.currentPeriodEnd) return true;
    const end = opts.currentPeriodEnd instanceof Date ? opts.currentPeriodEnd.getTime() : Date.parse(opts.currentPeriodEnd);
    if (!Number.isFinite(end)) return true;
    return end > (opts.now ?? Date.now());
  }
  return false;
}

/** Statuses where money stopped or never arrived. The plan is not active. */
export function subscriptionStatusIsLapsed(status: string | null | undefined): boolean {
  const s = String(status ?? "").trim().toLowerCase();
  return (
    s === "past_due" ||
    s === "unpaid" ||
    s === "incomplete" ||
    s === "incomplete_expired" ||
    s === "revoked" ||
    s === "expired" ||
    s === "refunded"
  );
}

/** When Polar says the object changed (ISO), or "". Used so a late old event cannot win. */
export function polarEventTime(payload: Record<string, unknown>): string {
  const data = payloadData(payload);
  for (const raw of [data.modified_at, data.modifiedAt, payload.timestamp]) {
    const v = String(raw ?? "").trim();
    if (!v) continue;
    const t = Date.parse(v);
    if (Number.isFinite(t)) return new Date(t).toISOString();
  }
  return "";
}

/** A refund that takes the plan away: order.refunded (full) or a succeeded refund that revokes benefits. */
export function polarEventIsRefund(payload: Record<string, unknown> | null | undefined): boolean {
  if (!payload) return false;
  const type = polarEventType(payload);
  const data = payloadData(payload);
  const status = String(data.status ?? "").trim().toLowerCase();
  if (type === "order.refunded" || type.endsWith("order.refunded")) {
    return status !== "partially_refunded";
  }
  if (type === "refund.created" || type === "refund.updated" || type.endsWith("refund.created") || type.endsWith("refund.updated")) {
    if (data.revoke_benefits === false || data.revokeBenefits === false) return false;
    return status === "succeeded";
  }
  return false;
}

/** past_due / unpaid style event: returns the status to store, or "". */
export function polarEventLapsedStatus(payload: Record<string, unknown> | null | undefined): string {
  if (!payload) return "";
  const type = polarEventType(payload);
  if (type === "subscription.past_due" || type.endsWith("subscription.past_due")) return "past_due";
  const status = String(payloadData(payload).status ?? "").trim().toLowerCase();
  if (type.endsWith("subscription.updated") || type.endsWith("subscription.created")) {
    if (status === "past_due" || status === "unpaid" || status === "incomplete" || status === "incomplete_expired") {
      return status;
    }
  }
  return "";
}

export async function createPolarCheckout(opts: {
  email: string;
  userId: string;
  successUrl: string;
  interval: PlanInterval;
  returnUrl?: string;
  /** When set (including ""), skip the launch discount and use this Polar discount id. */
  discountId?: string;
}): Promise<{ ok: true; url: string } | { ok: false; error: string }> {
  const token = polarToken();
  const productId = polarProductId(opts.interval);
  if (!token || !productId) {
    console.error("[polar] checkout is not configured for", opts.interval);
    return { ok: false, error: CHECKOUT_UNAVAILABLE };
  }
  const metadata = { user_id: opts.userId, email: opts.email, interval: opts.interval };
  const bodies: Record<string, unknown>[] = [
    {
      products: [productId],
      success_url: opts.successUrl,
      return_url: opts.returnUrl || opts.successUrl.replace(/\?.*$/, ""),
      customer_email: opts.email,
      external_customer_id: opts.userId,
      metadata,
      customer_metadata: metadata,
    },
    {
      products: [productId],
      success_url: opts.successUrl,
      customer_email: opts.email,
      external_customer_id: opts.userId,
      metadata,
    },
    {
      products: [productId],
      success_url: opts.successUrl,
      customer_email: opts.email,
      metadata,
    },
    {
      product_id: productId,
      success_url: opts.successUrl,
      customer_email: opts.email,
      metadata,
    },
  ];
  const discount =
    opts.discountId !== undefined ? opts.discountId.trim() : polarDiscountId(opts.interval);
  if (discount) {
    for (const body of bodies) body.discount_id = discount;
  }

  const urls = [`${polarBase()}/v1/checkouts/`, `${polarBase()}/v1/checkouts/custom/`];
  let last = CHECKOUT_UNAVAILABLE;
  for (const body of bodies) {
    for (const url of urls) {
      try {
        const res = await polarFetch(url, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify(body),
        });
        const raw = await res.text();
        let json: {
          url?: string;
          id?: string;
          detail?: unknown;
          error?: string;
        } = {};
        try {
          json = JSON.parse(raw) as typeof json;
        } catch {
          json = {};
        }
        if (res.ok && json.url) return { ok: true, url: json.url };
        last = polarFriendlyError(res.status, json.detail || json.error || raw.slice(0, 240));
        if (res.status === 401 || res.status === 403) return { ok: false, error: last };
      } catch (err) {
        console.error("[polar] checkout network error", err instanceof Error ? err.message : err);
        last = CHECKOUT_UNAVAILABLE;
      }
    }
  }
  return { ok: false, error: last };
}

export async function fetchPolarCheckout(id: string): Promise<Record<string, unknown> | null> {
  const token = polarToken();
  if (!token || !id) return null;
  const res = await polarFetch(`${polarBase()}/v1/checkouts/${encodeURIComponent(id)}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
  });
  if (!res.ok) return null;
  return (await res.json()) as Record<string, unknown>;
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

/** Poll Polar until succeeded/failed, or the confirmed checkout already has an order. */
export async function waitForPolarCheckout(
  id: string,
  tries = 10,
): Promise<Record<string, unknown> | null> {
  let last: Record<string, unknown> | null = null;
  for (let i = 0; i < tries; i++) {
    const checkout = await fetchPolarCheckout(id);
    if (checkout) last = checkout;
    if (polarStatusIsPaid(checkout) || polarCheckoutIsReady(checkout)) return checkout;
    const status = polarCheckoutStatus(checkout);
    if (status === "failed" || status === "expired") return checkout;
    if (status && !polarCheckoutNeedsPoll(checkout)) return checkout;
    await sleep(400 + i * 180);
  }
  return last;
}

export async function lookupPolarCustomer(opts: {
  email?: string | null;
  externalId?: string | null;
}): Promise<string> {
  const token = polarToken();
  if (!token) return "";
  const queries: string[] = [];
  const em = (opts.email ?? "").trim().toLowerCase();
  const ext = (opts.externalId ?? "").trim();
  if (em) queries.push(`${polarBase()}/v1/customers/?email=${encodeURIComponent(em)}&limit=1`);
  if (ext) {
    queries.push(`${polarBase()}/v1/customers/?external_id=${encodeURIComponent(ext)}&limit=1`);
    queries.push(`${polarBase()}/v1/customers/?externalId=${encodeURIComponent(ext)}&limit=1`);
  }
  for (const url of queries) {
    try {
      const res = await polarFetch(url, {
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      });
      if (!res.ok) continue;
      const json = (await res.json()) as Record<string, unknown>;
      const items = Array.isArray(json.items)
        ? json.items
        : Array.isArray((json.result as { items?: unknown[] } | undefined)?.items)
          ? ((json.result as { items: unknown[] }).items)
          : [];
      const first = items[0];
      if (first && typeof first === "object") {
        const id = String((first as { id?: string }).id ?? "").trim();
        if (id) return id;
      }
    } catch {
      /* try next */
    }
  }
  return "";
}

export async function ensurePolarCustomer(opts: {
  email: string;
  externalId: string;
}): Promise<string> {
  const existing = await lookupPolarCustomer(opts);
  if (existing) {
    await patchPolarCustomerEmail(existing, opts.email);
    return existing;
  }
  const token = polarToken();
  if (!token || !opts.email) return "";
  try {
    const res = await polarFetch(`${polarBase()}/v1/customers/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        email: opts.email,
        external_id: opts.externalId,
        metadata: { user_id: opts.externalId },
      }),
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    const id = String(json.id ?? asRecord(json.data).id ?? "").trim();
    if (res.ok && id) return id;
  } catch {
    /* fall through */
  }
  return lookupPolarCustomer(opts);
}

async function patchPolarCustomerEmail(id: string, email: string) {
  const token = polarToken();
  const em = email.trim().toLowerCase();
  if (!token || !id || !em) return;
  try {
    await polarFetch(`${polarBase()}/v1/customers/${encodeURIComponent(id)}`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({ email: em }),
    });
  } catch {
    /* Polar already has an email, or this org cannot patch — checkout still sends customer_email. */
  }
}

export async function polarPublicPortalUrl(): Promise<string> {
  const explicit = (process.env.POLAR_PORTAL_URL ?? process.env.POLAR_CUSTOMER_PORTAL_URL ?? "").trim();
  if (explicit.startsWith("http")) return explicit;
  const slug = (process.env.POLAR_ORG_SLUG ?? process.env.POLAR_ORGANIZATION_SLUG ?? "").trim();
  const host = polarBase().includes("sandbox") ? "https://sandbox.polar.sh" : "https://polar.sh";
  if (slug) return `${host}/${slug}/portal`;
  const token = polarToken();
  if (!token) return "";
  try {
    const res = await polarFetch(`${polarBase()}/v1/organizations/?limit=1`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    });
    if (!res.ok) return "";
    const json = (await res.json()) as Record<string, unknown>;
    const items = Array.isArray(json.items) ? json.items : [];
    const first = items[0];
    if (first && typeof first === "object") {
      const rec = first as { slug?: string; name?: string };
      const s = String(rec.slug ?? "").trim();
      if (s) return `${host}/${s}/portal`;
    }
  } catch {
    /* ignore */
  }
  return "";
}

export function polarPortalUrlFromPayload(json: Record<string, unknown>): string {
  const data = asRecord(json.data);
  const candidates = [
    json.customer_portal_url,
    json.customerPortalUrl,
    json.portal_url,
    json.portalUrl,
    json.url,
    data.customer_portal_url,
    data.customerPortalUrl,
    data.portal_url,
    data.url,
  ];
  for (const c of candidates) {
    const v = String(c ?? "").trim();
    if (v.startsWith("http")) return v;
  }
  const token = String(json.token ?? data.token ?? "").trim();
  if (token && /^polar_cst_/i.test(token)) {
    const host = polarBase().includes("sandbox") ? "https://sandbox.polar.sh" : "https://polar.sh";
    return `${host}/customer-portal?customer_session_token=${encodeURIComponent(token)}`;
  }
  return "";
}

export async function createCustomerPortalSession(opts: {
  customerId?: string;
  externalCustomerId?: string;
  email?: string;
  returnUrl?: string;
}): Promise<{ ok: true; url: string } | { ok: false; error: string }> {
  const token = polarToken();
  if (!token) {
    console.error("[polar] customer portal requested but Polar is not configured");
    return { ok: false, error: "Billing isn't available right now. Try again in a minute." };
  }
  let customerId = (opts.customerId ?? "").trim();
  if (!customerId && (opts.email || opts.externalCustomerId)) {
    customerId = await ensurePolarCustomer({
      email: opts.email ?? "",
      externalId: opts.externalCustomerId ?? "",
    });
  }
  const bodies: Record<string, unknown>[] = [];
  const returnUrl = opts.returnUrl;
  if (customerId) {
    bodies.push({ customer_id: customerId, ...(returnUrl ? { return_url: returnUrl } : {}) });
    bodies.push({ customer_id: customerId });
  }
  if (opts.externalCustomerId) {
    bodies.push({
      customer_external_id: opts.externalCustomerId,
      ...(returnUrl ? { return_url: returnUrl } : {}),
    });
    bodies.push({ external_customer_id: opts.externalCustomerId });
    bodies.push({ customer_external_id: opts.externalCustomerId });
  }
  if (!bodies.length) {
    const fallback = await polarPublicPortalUrl();
    if (fallback) return { ok: true, url: fallback };
    return { ok: false, error: "No Polar customer on this account yet. Subscribe once, then manage it here." };
  }
  const urls = [`${polarBase()}/v1/customer-sessions/`, `${polarBase()}/v1/customer-sessions`];
  let last = "Billing isn't available right now. Try again in a minute.";
  for (const body of bodies) {
    for (const url of urls) {
      try {
        const res = await polarFetch(url, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify(body),
        });
        const raw = await res.text();
        let json: Record<string, unknown> = {};
        try {
          json = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          json = {};
        }
        const portal = polarPortalUrlFromPayload(json);
        if (res.ok && portal.startsWith("http")) return { ok: true, url: portal };
        polarFriendlyError(res.status, json.detail || json.error || raw.slice(0, 240));
        if (res.status === 401 || res.status === 403) return { ok: false, error: last };
      } catch (err) {
        console.error("[polar] portal network error", err instanceof Error ? err.message : err);
      }
    }
  }
  const fallback = await polarPublicPortalUrl();
  if (fallback) return { ok: true, url: fallback };
  return { ok: false, error: last };
}

export function extractInterval(payload: Record<string, unknown>): PlanInterval | "" {
  const data = payloadData(payload);
  const metadata = {
    ...asRecord(payload.metadata),
    ...asRecord(data.metadata),
    ...asRecord(asRecord(data.order).metadata),
  };
  const fromMeta = String(metadata.interval ?? "").trim().toLowerCase();
  if (fromMeta === "year" || fromMeta === "yearly") return "year";
  if (fromMeta === "month" || fromMeta === "monthly") return "month";
  const rec = String(
    data.recurring_interval ??
      data.recurringInterval ??
      asRecord(data.product).recurring_interval ??
      asRecord(data.product).recurringInterval ??
      asRecord(data.price).recurring_interval ??
      asRecord(data.price).recurringInterval ??
      "",
  )
    .trim()
    .toLowerCase();
  if (rec === "year" || rec === "yearly") return "year";
  if (rec === "month" || rec === "monthly") return "month";
  return "";
}

export function extractOrder(payload: Record<string, unknown>) {
  const type = polarEventType(payload);
  const data = payloadData(payload);
  const nestedOrder = asRecord(data.order);
  const nestedSub = asRecord(data.subscription);
  const customer = asRecord(data.customer);
  const metadata = {
    ...asRecord(payload.metadata),
    ...asRecord(nestedOrder.metadata),
    ...asRecord(nestedSub.metadata),
    ...asRecord(data.metadata),
  };
  const email = String(
    data.customer_email ?? customer.email ?? metadata.email ?? nestedOrder.customer_email ?? "",
  )
    .trim()
    .toLowerCase();
  const userId = String(metadata.user_id ?? "").trim();

  const dataOrderId = String(
    data.order_id ?? data.orderId ?? nestedOrder.id ?? "",
  ).trim();
  const dataId = String(data.id ?? "").trim();
  const fromOrder = type.startsWith("order.");
  const fromCheckout = type.startsWith("checkout.");
  const fromSub = type.startsWith("subscription.");

  let orderId = dataOrderId;
  if (!orderId && fromOrder) orderId = dataId;
  if (!isRealPolarOrderId(orderId) || (fromCheckout && orderId === dataId)) {
    orderId = isRealPolarOrderId(dataOrderId) ? dataOrderId : "";
  }

  let checkoutId = String(
    data.checkout_id ?? data.checkoutId ?? nestedOrder.checkout_id ?? nestedOrder.checkoutId ?? "",
  ).trim();
  if (!checkoutId && fromCheckout) checkoutId = dataId;
  if (!checkoutId && !fromOrder && !fromCheckout && !fromSub) {
    checkoutId = dataId;
  }

  let subscriptionId = String(
    data.subscription_id ??
      data.subscriptionId ??
      nestedSub.id ??
      nestedOrder.subscription_id ??
      nestedOrder.subscriptionId ??
      "",
  ).trim();
  if (!subscriptionId && fromSub) subscriptionId = dataId;
  if (!isRealPolarSubscriptionId(subscriptionId)) subscriptionId = "";

  const amount = Number(data.amount ?? data.total_amount ?? data.net_amount ?? nestedOrder.amount ?? 0) || 0;
  const customerId = String(
    data.customer_id ?? data.customerId ?? customer.id ?? nestedOrder.customer_id ?? nestedOrder.customerId ?? "",
  ).trim();
  const interval = extractInterval(payload);
  const subStatus = String(data.status ?? nestedSub.status ?? "")
    .trim()
    .toLowerCase();
  const periodEnd = String(
    data.current_period_end ??
      data.currentPeriodEnd ??
      nestedSub.current_period_end ??
      nestedSub.currentPeriodEnd ??
      "",
  ).trim();
  const cancelAtPeriodEnd =
    data.cancel_at_period_end === true ||
    data.cancelAtPeriodEnd === true ||
    nestedSub.cancel_at_period_end === true;
  return {
    email,
    userId,
    orderId,
    checkoutId,
    subscriptionId,
    amount,
    customerId,
    interval,
    subStatus,
    currentPeriodEnd: periodEnd,
    cancelAtPeriodEnd,
    data,
    metadata,
  };
}

function polarListDiscounts(raw: unknown): Record<string, unknown>[] {
  if (!raw || typeof raw !== "object") return [];
  const rec = raw as Record<string, unknown>;
  if (Array.isArray(rec.items)) return rec.items.filter((x) => x && typeof x === "object") as Record<string, unknown>[];
  const nested = rec.result;
  if (nested && typeof nested === "object" && Array.isArray((nested as { items?: unknown }).items)) {
    return ((nested as { items: unknown[] }).items).filter((x) => x && typeof x === "object") as Record<string, unknown>[];
  }
  return [];
}

function discountLooksLikeReferral(item: Record<string, unknown>): boolean {
  const name = String(item.name ?? "").toLowerCase();
  const code = String(item.code ?? "").toUpperCase();
  if (code === REFERRAL_DISCOUNT_CODE) return true;
  if (name.includes("invite") && (name.includes("50") || name.includes("month"))) return true;
  const meta = item.metadata;
  if (meta && typeof meta === "object" && String((meta as { stomplab?: string }).stomplab ?? "") === "referral_month") {
    return true;
  }
  return false;
}

let referralDiscountMemo = "";
let referralDiscountInflight: Promise<string> | null = null;

async function lookupOrCreateReferralDiscount(): Promise<string> {
  const token = polarToken();
  if (!token) return "";
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
    "Content-Type": "application/json",
  };
  try {
    const listed = await polarFetch(`${polarBase()}/v1/discounts/?limit=100`, { headers });
    if (listed.ok) {
      const json = await listed.json();
      const hit = polarListDiscounts(json).find(discountLooksLikeReferral);
      const id = String(hit?.id ?? "").trim();
      if (id) return id;
    }
  } catch {
    /* create below */
  }

  const monthly = polarProductId("month");
  const base: Record<string, unknown> = {
    name: REFERRAL_DISCOUNT_NAME,
    duration: "once",
    code: REFERRAL_DISCOUNT_CODE,
    metadata: { stomplab: "referral_month" },
  };
  if (monthly) base.products = [monthly];
  const bodies: Record<string, unknown>[] = [
    { ...base, type: "percentage", basis_points: 5000 },
    { ...base, type: "percentage", amount: 50 },
    { ...base, type: "fixed", amount: 350, currency: "usd" },
    { ...base, type: "fixed", amounts: { usd: 350 } },
  ];
  for (const body of bodies) {
    try {
      const res = await polarFetch(`${polarBase()}/v1/discounts/`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });
      const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      const id = String(json.id ?? "").trim();
      if (res.ok && id) return id;
    } catch {
      /* try next shape */
    }
  }
  return "";
}

/** Polar discount id for the invite 50% month. Env, existing discount, or create. */
export async function ensureReferralDiscountId(): Promise<string> {
  const fromEnv = polarReferralDiscountId();
  if (fromEnv) return fromEnv;
  if (referralDiscountMemo) return referralDiscountMemo;
  if (referralDiscountInflight) return referralDiscountInflight;
  referralDiscountInflight = lookupOrCreateReferralDiscount()
    .then((id) => {
      if (id) referralDiscountMemo = id;
      return id;
    })
    .finally(() => {
      referralDiscountInflight = null;
    });
  return referralDiscountInflight;
}

/** Attach a duration=once discount to the next invoice. */
export async function applyPolarSubscriptionDiscount(
  subscriptionId: string,
  discountId: string,
): Promise<boolean> {
  const token = polarToken();
  const sub = subscriptionId.trim();
  const disc = discountId.trim();
  if (!token || !sub || !disc) return false;
  const headers = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  const bodies: Record<string, unknown>[] = [
    { discount_id: disc },
    { discount_id: disc, proration_behavior: "none" },
    { discount_id: disc, proration_behavior: "next_period" },
  ];
  for (const body of bodies) {
    try {
      const res = await polarFetch(`${polarBase()}/v1/subscriptions/${encodeURIComponent(sub)}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify(body),
      });
      if (res.ok) return true;
    } catch {
      /* try next shape */
    }
  }
  return false;
}

/** Cancel at period end — user keeps access until Polar sends subscription.revoked. Never revoke immediately. */
export async function cancelPolarAtPeriodEnd(
  subscriptionId: string,
): Promise<{ ok: boolean; periodEnd: string | null; already: boolean }> {
  const token = polarToken();
  const sub = subscriptionId.trim();
  if (!token || !sub) return { ok: false, periodEnd: null, already: false };
  const headers = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  const bodies: Record<string, unknown>[] = [
    { cancel_at_period_end: true, customer_cancellation_reason: "unused" },
    { cancel_at_period_end: true },
    { cancelAtPeriodEnd: true },
  ];
  for (const body of bodies) {
    try {
      const res = await polarFetch(`${polarBase()}/v1/subscriptions/${encodeURIComponent(sub)}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify(body),
      });
      const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (res.ok) {
        const periodEnd = String(json.current_period_end ?? json.currentPeriodEnd ?? "").trim() || null;
        const already =
          json.cancel_at_period_end === true ||
          json.cancelAtPeriodEnd === true ||
          /canceled|cancelled/i.test(String(json.status ?? ""));
        return { ok: true, periodEnd, already };
      }
    } catch {
      /* try next shape */
    }
  }
  return { ok: false, periodEnd: null, already: false };
}

/** PATCH body that undoes a cancel-at-period-end (Polar SubscriptionCancel). */
export function polarResumeBody(): Record<string, unknown> {
  return { cancel_at_period_end: false };
}

/**
 * PATCH body that moves a subscription to another product (Polar
 * SubscriptionUpdateProduct). "invoice" charges the prorated difference now, so
 * a monthly payer switching to yearly pays the year today.
 */
export function polarChangeProductBody(productId: string): Record<string, unknown> {
  return { product_id: productId, proration_behavior: "invoice" };
}

async function patchPolarSubscription(
  subscriptionId: string,
  body: Record<string, unknown>,
): Promise<{ ok: boolean; json: Record<string, unknown> }> {
  const token = polarToken();
  const sub = subscriptionId.trim();
  if (!token || !sub) return { ok: false, json: {} };
  try {
    const res = await polarFetch(`${polarBase()}/v1/subscriptions/${encodeURIComponent(sub)}`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(body),
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { ok: res.ok, json };
  } catch {
    return { ok: false, json: {} };
  }
}

/** Keep a canceled subscription: it renews again at period end. */
export async function resumePolarSubscription(
  subscriptionId: string,
): Promise<{ ok: boolean; periodEnd: string | null }> {
  const res = await patchPolarSubscription(subscriptionId, polarResumeBody());
  if (!res.ok) return { ok: false, periodEnd: null };
  const periodEnd = String(res.json.current_period_end ?? res.json.currentPeriodEnd ?? "").trim() || null;
  return { ok: true, periodEnd };
}

/** Move a monthly subscription to the yearly product. */
export async function switchPolarSubscriptionToYearly(
  subscriptionId: string,
): Promise<{ ok: boolean; periodEnd: string | null }> {
  const product = polarProductId("year");
  if (!product) return { ok: false, periodEnd: null };
  const res = await patchPolarSubscription(subscriptionId, polarChangeProductBody(product));
  if (!res.ok) return { ok: false, periodEnd: null };
  const periodEnd = String(res.json.current_period_end ?? res.json.currentPeriodEnd ?? "").trim() || null;
  return { ok: true, periodEnd };
}

/** Best-effort Polar cancel when someone deletes their Lab account. Period-end, not an immediate revoke. */
export async function cancelPolarSubscription(subscriptionId: string): Promise<boolean> {
  const res = await cancelPolarAtPeriodEnd(subscriptionId);
  return res.ok;
}

export type PolarSubHit = {
  id: string;
  status: string;
  periodEnd: string;
  customerId: string;
  cancelAtPeriodEnd: boolean;
  interval: string;
};

export function polarSubHitFromItem(item: Record<string, unknown>): PolarSubHit | null {
  const id = String(item.id ?? "").trim();
  if (!isRealPolarSubscriptionId(id)) return null;
  return {
    id,
    status: String(item.status ?? "").trim().toLowerCase(),
    periodEnd: String(item.current_period_end ?? item.currentPeriodEnd ?? "").trim(),
    customerId: String(item.customer_id ?? item.customerId ?? asRecord(item.customer).id ?? "").trim(),
    cancelAtPeriodEnd: item.cancel_at_period_end === true || item.cancelAtPeriodEnd === true,
    interval: extractInterval(item),
  };
}

/** Find an active Polar subscription for this Lab account. */
export async function lookupPolarSubscription(opts: {
  email?: string | null;
  externalId?: string | null;
  customerId?: string | null;
}): Promise<PolarSubHit | null> {
  const token = polarToken();
  if (!token) return null;
  const headers = { Authorization: `Bearer ${token}`, Accept: "application/json" };
  const queries: string[] = [];
  let customerId = (opts.customerId ?? "").trim();
  const ext = (opts.externalId ?? "").trim();
  const em = (opts.email ?? "").trim();
  if (!customerId && (em || ext)) {
    try {
      customerId = await lookupPolarCustomer({ email: em || null, externalId: ext || null });
    } catch {
      customerId = "";
    }
  }
  if (customerId) queries.push(`${polarBase()}/v1/subscriptions/?customer_id=${encodeURIComponent(customerId)}&limit=20`);
  if (ext) {
    queries.push(`${polarBase()}/v1/subscriptions/?external_customer_id=${encodeURIComponent(ext)}&limit=20`);
    queries.push(`${polarBase()}/v1/subscriptions/?externalCustomerId=${encodeURIComponent(ext)}&limit=20`);
  }
  for (const url of queries) {
    try {
      const res = await polarFetch(url, { headers });
      if (!res.ok) continue;
      const json = await res.json();
      const items = polarListItems(json);
      const ranked = items.map((item) => polarSubHitFromItem(item)).filter((s): s is PolarSubHit => Boolean(s));
      const hit =
        ranked.find((s) => s.status === "active" || s.status === "trialing") ??
        ranked.find((s) => s.status === "canceled" || s.status === "cancelled") ??
        ranked[0];
      if (hit) return hit;
    } catch {
      /* try next */
    }
  }
  return null;
}


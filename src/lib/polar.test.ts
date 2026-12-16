import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  extractOrder,
  isRealPolarOrderId,
  polarCheckoutIsReady,
  polarCheckoutNeedsPoll,
  polarConfigured,
  polarEventIsPaid,
  polarEventIsSubscriptionGrant,
  polarEventIsSubscriptionCanceled,
  polarEventIsSubscriptionRevoke,
  polarFriendlyError,
  polarPortalUrlFromPayload,
  polarSetup,
  polarStatusIsPaid,
  purchaseLooksPaid,
  polarAdminStatsFromLists,
  polarDiscountId,
  polarReferralDiscountId,
  polarApiVersion,
  POLAR_API_VERSION_DEFAULT,
  createPolarCheckout,
  polarSubHitFromItem,
  polarChangeProductBody,
  polarResumeBody,
  resumePolarSubscription,
  switchPolarSubscriptionToYearly,
} from "./polar.ts";

describe("polarEventIsPaid", () => {
  it("never grants on checkout.created", () => {
    assert.equal(
      polarEventIsPaid({ type: "checkout.created", data: { id: "checkout_abc12345", status: "open" } }),
      false,
    );
  });
  it("never grants on order.created (pending)", () => {
    assert.equal(
      polarEventIsPaid({ type: "order.created", data: { id: "order_abc12345", status: "pending" } }),
      false,
    );
  });
  it("never treats confirmed/complete as paid until an order exists", () => {
    assert.equal(polarStatusIsPaid({ status: "confirmed" }), false);
    assert.equal(polarStatusIsPaid({ status: "complete" }), false);
    assert.equal(polarStatusIsPaid({ status: "open" }), false);
    assert.equal(
      polarEventIsPaid({ type: "checkout.updated", data: { id: "checkout_abc12345", status: "confirmed" } }),
      false,
    );
    assert.equal(polarCheckoutNeedsPoll({ status: "complete" }), true);
    assert.equal(
      polarCheckoutIsReady({
        status: "complete",
        order_id: "order_abc12345",
      }),
      true,
    );
    assert.equal(polarCheckoutIsReady({ status: "confirmed" }), false);
    assert.equal(
      polarCheckoutIsReady({
        status: "confirmed",
        order_id: "order_abc12345",
      }),
      true,
    );
  });
  it("grants on order.paid", () => {
    assert.equal(
      polarEventIsPaid({ type: "order.paid", data: { id: "order_abc12345", status: "paid" } }),
      true,
    );
  });
  it("grants on checkout succeeded/paid only", () => {
    assert.equal(
      polarEventIsPaid({
        type: "checkout.updated",
        data: { id: "checkout_abc12345", status: "succeeded", order_id: "order_abc12345" },
      }),
      true,
    );
    assert.equal(polarStatusIsPaid({ status: "paid" }), true);
    assert.equal(polarStatusIsPaid({ status: "succeeded" }), true);
  });
});

describe("extractOrder", () => {
  it("does not use a checkout id as the order id", () => {
    const order = extractOrder({
      type: "checkout.created",
      data: { id: "checkout_abc12345", status: "open", customer_email: "a@b.com" },
    });
    assert.equal(order.orderId, "");
    assert.equal(order.checkoutId, "checkout_abc12345");
  });
  it("reads order.id on order.paid", () => {
    const order = extractOrder({
      type: "order.paid",
      data: {
        id: "order_real_999",
        checkout_id: "checkout_abc12345",
        customer_email: "a@b.com",
        metadata: { user_id: "user-1" },
        amount: 1900,
      },
    });
    assert.equal(order.orderId, "order_real_999");
    assert.equal(order.checkoutId, "checkout_abc12345");
    assert.equal(order.userId, "user-1");
    assert.equal(order.email, "a@b.com");
  });
  it("reads subscription.id on subscription.active", () => {
    const order = extractOrder({
      type: "subscription.active",
      data: {
        id: "sub_real_99999",
        status: "active",
        customer_email: "a@b.com",
        metadata: { user_id: "user-1", interval: "month" },
        recurring_interval: "month",
      },
    });
    assert.equal(order.subscriptionId, "sub_real_99999");
    assert.equal(order.email, "a@b.com");
    assert.equal(order.interval, "month");
    assert.equal(order.orderId, "");
  });
  it("reads current_period_end on a canceled subscription", () => {
    const order = extractOrder({
      type: "subscription.canceled",
      data: {
        id: "sub_real_99999",
        status: "canceled",
        current_period_end: "2026-10-18T00:00:00Z",
        cancel_at_period_end: true,
        customer_email: "a@b.com",
      },
    });
    assert.equal(order.subscriptionId, "sub_real_99999");
    assert.equal(order.currentPeriodEnd, "2026-10-18T00:00:00Z");
    assert.equal(order.cancelAtPeriodEnd, true);
  });
  it("reads checkout.order_id on a succeeded checkout", () => {
    const order = extractOrder({
      type: "checkout.updated",
      data: {
        id: "checkout_abc12345",
        order_id: "order_real_999",
        status: "succeeded",
        customer_email: "a@b.com",
      },
    });
    assert.equal(order.orderId, "order_real_999");
    assert.equal(order.checkoutId, "checkout_abc12345");
  });
  it("reads camelCase Polar ids on a succeeded checkout", () => {
    const order = extractOrder({
      type: "checkout.updated",
      data: {
        id: "checkout_abc12345",
        orderId: "order_real_888",
        subscriptionId: "sub_real_88888",
        customerId: "cust_real_888",
        status: "succeeded",
        customer_email: "a@b.com",
      },
    });
    assert.equal(order.orderId, "order_real_888");
    assert.equal(order.subscriptionId, "sub_real_88888");
    assert.equal(order.customerId, "cust_real_888");
  });
});

describe("isRealPolarOrderId", () => {
  it("rejects empty and checkout-prefixed ids", () => {
    assert.equal(isRealPolarOrderId(""), false);
    assert.equal(isRealPolarOrderId("short"), false);
    assert.equal(isRealPolarOrderId("checkout_abc12345"), false);
    assert.equal(isRealPolarOrderId("order_abc12345"), true);
  });
});

describe("purchaseLooksPaid", () => {
  it("rejects stolen checkout.created rows", () => {
    assert.equal(purchaseLooksPaid({ type: "checkout.created", data: { id: "checkout_abc12345" } }), false);
    assert.equal(purchaseLooksPaid({ type: "order.paid", data: { id: "order_abc12345", status: "paid" } }), true);
  });
  it("grants on subscription.active", () => {
    assert.equal(polarEventIsSubscriptionGrant({ type: "subscription.active", data: { id: "sub_abc12345", status: "active" } }), true);
    assert.equal(purchaseLooksPaid({ type: "subscription.active", data: { id: "sub_abc12345", status: "active" } }), true);
  });
  it("does not grant on subscription.canceled", () => {
    assert.equal(
      polarEventIsPaid({ type: "subscription.canceled", data: { id: "sub_abc12345", status: "canceled" } }),
      false,
    );
    assert.equal(
      polarEventIsSubscriptionGrant({ type: "subscription.canceled", data: { id: "sub_abc12345", status: "canceled" } }),
      false,
    );
    assert.equal(
      polarEventIsSubscriptionCanceled({ type: "subscription.canceled", data: { id: "sub_abc12345", status: "canceled" } }),
      true,
    );
    assert.equal(
      polarEventIsSubscriptionCanceled({
        type: "subscription.updated",
        data: { id: "sub_abc12345", status: "active", cancel_at_period_end: true, current_period_end: "2026-10-01T00:00:00Z" },
      }),
      true,
    );
  });
  it("revokes on subscription.revoked", () => {
    assert.equal(
      polarEventIsSubscriptionRevoke({ type: "subscription.revoked", data: { id: "sub_abc12345", status: "revoked" } }),
      true,
    );
  });
});

describe("polarPortalUrlFromPayload", () => {
  it("reads customer_portal_url and polar_cst tokens", () => {
    assert.equal(
      polarPortalUrlFromPayload({ customer_portal_url: "https://polar.sh/portal/abc" }),
      "https://polar.sh/portal/abc",
    );
    assert.equal(
      polarPortalUrlFromPayload({ data: { customer_portal_url: "https://sandbox.polar.sh/portal/x" } }),
      "https://sandbox.polar.sh/portal/x",
    );
    assert.match(
      polarPortalUrlFromPayload({ token: "polar_cst_abc123" }),
      /customer-portal\?customer_session_token=polar_cst_abc123/,
    );
    assert.equal(polarPortalUrlFromPayload({ url: "/relative" }), "");
  });
});

describe("polarFriendlyError", () => {
  it("never shows env names, the raw Polar detail, or Unauthorized to a player", () => {
    const quiet = console.error;
    console.error = () => undefined;
    try {
      for (const [status, detail] of [
        [401, "Unauthorized"],
        [422, "Product not found"],
        [404, ""],
        [422, "Invalid success_url"],
        [500, "boom POLAR_ACCESS_TOKEN"],
      ] as const) {
        const msg = polarFriendlyError(status, detail);
        assert.equal(msg, "Checkout isn't available right now. Try again in a minute.");
        assert.equal(/POLAR_|unauthorized|success_url|product/i.test(msg), false);
      }
      assert.match(polarFriendlyError(422, "customer email is required"), /needs the email/);
    } finally {
      console.error = quiet;
    }
  });
});

describe("polarSetup", () => {
  const keys = [
    "POLAR_ACCESS_TOKEN",
    "POLAR_OAT",
    "POLAR_PRODUCT_ID_MONTHLY",
    "POLAR_PRODUCT_ID_YEARLY",
    "POLAR_PRODUCT_ID",
    "POLAR_MONTHLY_PRODUCT_ID",
    "POLAR_YEARLY_PRODUCT_ID",
    "POLAR_PRODUCT_MONTHLY",
    "POLAR_PRODUCT_YEARLY",
    "POLAR_DISCOUNT_ID_REFERRAL",
    "POLAR_REFERRAL_DISCOUNT_ID",
    "POLAR_WEBHOOK_SECRET",
  ] as const;

  function snap() {
    return Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  }

  function restore(prev: Record<string, string | undefined>) {
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  }

  it("lists token / monthly / yearly independently and stays ready with only yearly", () => {
    const prev = snap();
    try {
      process.env.POLAR_ACCESS_TOKEN = "polar_tok";
      delete process.env.POLAR_OAT;
      delete process.env.POLAR_PRODUCT_ID_MONTHLY;
      delete process.env.POLAR_PRODUCT_ID;
      delete process.env.POLAR_MONTHLY_PRODUCT_ID;
      delete process.env.POLAR_PRODUCT_MONTHLY;
      delete process.env.POLAR_DISCOUNT_ID_REFERRAL;
      delete process.env.POLAR_REFERRAL_DISCOUNT_ID;
      delete process.env.POLAR_WEBHOOK_SECRET;
      process.env.POLAR_PRODUCT_ID_YEARLY = "prod_year";
      const s = polarSetup();
      assert.equal(s.token, true);
      assert.equal(s.monthly, false);
      assert.equal(s.yearly, true);
      assert.equal(s.referral, false);
      assert.equal(s.webhook, false);
      assert.equal(s.ready, true);
      assert.equal(polarConfigured(), true);
    } finally {
      restore(prev);
    }
  });

  it("accepts POLAR_YEARLY_PRODUCT_ID as an alias", () => {
    const prev = snap();
    try {
      process.env.POLAR_ACCESS_TOKEN = "polar_tok";
      delete process.env.POLAR_PRODUCT_ID_YEARLY;
      delete process.env.POLAR_PRODUCT_YEARLY;
      process.env.POLAR_YEARLY_PRODUCT_ID = "prod_year_alias";
      const s = polarSetup();
      assert.equal(s.yearly, true);
      assert.equal(s.ready, true);
    } finally {
      restore(prev);
    }
  });

  it("is not ready when the token is missing even if product ids are set", () => {
    const prev = snap();
    try {
      delete process.env.POLAR_ACCESS_TOKEN;
      delete process.env.POLAR_OAT;
      process.env.POLAR_PRODUCT_ID_MONTHLY = "prod_month";
      process.env.POLAR_PRODUCT_ID_YEARLY = "prod_year";
      const s = polarSetup();
      assert.equal(s.token, false);
      assert.equal(s.monthly, true);
      assert.equal(s.yearly, true);
      assert.equal(s.ready, false);
    } finally {
      restore(prev);
    }
  });
});

describe("polarDiscountId", () => {
  const keys = [
    "POLAR_DISCOUNT_ID",
    "POLAR_DISCOUNT_ID_MONTHLY",
    "POLAR_DISCOUNT_ID_YEARLY",
    "POLAR_MONTHLY_DISCOUNT_ID",
    "POLAR_YEARLY_DISCOUNT_ID",
    "POLAR_DISCOUNT_ID_REFERRAL",
    "POLAR_REFERRAL_DISCOUNT_ID",
  ] as const;
  function snap() {
    return Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  }
  function restore(prev: Record<string, string | undefined>) {
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  }
  it("does not apply the shared launch discount to yearly", () => {
    const prev = snap();
    try {
      process.env.POLAR_DISCOUNT_ID = "disc_shared_20";
      delete process.env.POLAR_DISCOUNT_ID_YEARLY;
      delete process.env.POLAR_YEARLY_DISCOUNT_ID;
      delete process.env.POLAR_DISCOUNT_ID_MONTHLY;
      delete process.env.POLAR_MONTHLY_DISCOUNT_ID;
      assert.equal(polarDiscountId("year"), "");
      assert.equal(polarDiscountId("month"), "disc_shared_20");
      assert.equal(polarReferralDiscountId(), "");
    } finally {
      restore(prev);
    }
  });
  it("keeps the invite 50% discount off the launch monthly id", () => {
    const prev = snap();
    try {
      process.env.POLAR_DISCOUNT_ID = "disc_shared_20";
      process.env.POLAR_DISCOUNT_ID_REFERRAL = "disc_invite_50";
      assert.equal(polarDiscountId("month"), "disc_shared_20");
      assert.equal(polarReferralDiscountId(), "disc_invite_50");
    } finally {
      restore(prev);
    }
  });
});

describe("polarSubHitFromItem", () => {
  it("reads monthly vs yearly recurring_interval", () => {
    const month = polarSubHitFromItem({
      id: "sub_month_123",
      status: "active",
      current_period_end: "2026-10-20T00:00:00Z",
      customer_id: "cus_1",
      recurring_interval: "month",
    });
    assert.equal(month?.interval, "month");
    assert.equal(month?.id, "sub_month_123");
    const year = polarSubHitFromItem({
      id: "sub_year_1234",
      status: "active",
      product: { recurring_interval: "year" },
    });
    assert.equal(year?.interval, "year");
    assert.equal(polarSubHitFromItem({ id: "short" }), null);
  });
});

describe("polarAdminStatsFromLists", () => {
  it("sums paid customer orders and skips owner Polar tests", () => {
    const stats = polarAdminStatsFromLists(
      {
        items: [
          {
            id: "ord_paid",
            created_at: "2026-09-01T00:00:00Z",
            amount: 699,
            paid: true,
            customer: { email: "fan@example.com" },
            metadata: { user_id: "u1" },
          },
          {
            id: "ord_year",
            created_at: "2026-09-02T00:00:00Z",
            amount: 7500,
            status: "paid",
            customer_email: "other@example.com",
          },
          {
            id: "ord_owner",
            amount: 699,
            paid: true,
            customer: { email: "stomplab1@gmail.com" },
          },
          {
            id: "ord_open",
            amount: 699,
            paid: false,
            status: "pending",
            customer: { email: "pending@example.com" },
          },
        ],
      },
      {
        items: [
          {
            id: "sub_m",
            status: "active",
            amount: 699,
            recurring_interval: "month",
            customer: { email: "fan@example.com" },
          },
          {
            id: "sub_y",
            status: "active",
            amount: 7500,
            recurring_interval: "year",
            customer: { email: "other@example.com" },
          },
          {
            id: "sub_owner",
            status: "active",
            amount: 699,
            recurring_interval: "month",
            customer: { email: "stomplab1@gmail.com" },
          },
        ],
      },
      ["stomplab1@gmail.com"],
    );
    assert.equal(stats.source, "polar");
    assert.equal(stats.revenueCents, 699 + 7500);
    assert.equal(stats.subscribedCount, 2);
    assert.equal(stats.mrrCents, 699 + Math.round(7500 / 12));
    assert.equal(stats.purchases.length, 2);
    assert.equal(stats.purchases[0]?.email, "fan@example.com");
  });

  it("reads Polar { items } and raw arrays the same way", () => {
    const fromArray = polarAdminStatsFromLists(
      [{ id: "o1", amount: 699, paid: true, customer: { email: "a@b.com" } }],
      [{ id: "s1", status: "trialing", amount: 699, recurring_interval: "month", customer: { email: "a@b.com" } }],
    );
    assert.equal(fromArray.revenueCents, 699);
    assert.equal(fromArray.subscribedCount, 1);
    const empty = polarAdminStatsFromLists({ items: [] }, { items: [] });
    assert.equal(empty.revenueCents, 0);
    assert.equal(empty.subscribedCount, 0);
    assert.equal(empty.source, "polar");
  });
});

describe("subscription PATCH requests", () => {
  async function capture(run: () => Promise<unknown>) {
    const calls: { url: string; method?: string; body: unknown }[] = [];
    const realFetch = globalThis.fetch;
    const env = { ...process.env };
    process.env.POLAR_ACCESS_TOKEN = "polar_test_token";
    process.env.POLAR_PRODUCT_ID_YEARLY = "prod_yearly_1";
    delete process.env.POLAR_API_URL;
    delete process.env.POLAR_SERVER;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), method: init?.method, body: JSON.parse(String(init?.body ?? "{}")) });
      return new Response(JSON.stringify({ current_period_end: "2026-11-24T00:00:00Z" }), { status: 200 });
    }) as typeof fetch;
    try {
      const result = await run();
      return { calls, result };
    } finally {
      globalThis.fetch = realFetch;
      process.env = env;
    }
  }

  it("resume clears cancel_at_period_end on that subscription", async () => {
    const { calls, result } = await capture(() => resumePolarSubscription("sub_abc12345"));
    assert.deepEqual(result, { ok: true, periodEnd: "2026-11-24T00:00:00Z" });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "PATCH");
    assert.equal(calls[0].url, "https://api.polar.sh/v1/subscriptions/sub_abc12345");
    assert.deepEqual(calls[0].body, { cancel_at_period_end: false });
  });

  it("switch to yearly sends the yearly product and invoices the difference", async () => {
    const { calls, result } = await capture(() => switchPolarSubscriptionToYearly("sub_abc12345"));
    assert.deepEqual(result, { ok: true, periodEnd: "2026-11-24T00:00:00Z" });
    assert.equal(calls[0].method, "PATCH");
    assert.deepEqual(calls[0].body, { product_id: "prod_yearly_1", proration_behavior: "invoice" });
    assert.deepEqual(polarChangeProductBody("p"), { product_id: "p", proration_behavior: "invoice" });
    assert.deepEqual(polarResumeBody(), { cancel_at_period_end: false });
  });
});

describe("Polar API version pin", () => {
  async function headersFor(run: () => Promise<unknown>, version?: string) {
    const seen: Record<string, string>[] = [];
    const realFetch = globalThis.fetch;
    const env = { ...process.env };
    process.env.POLAR_ACCESS_TOKEN = "polar_test_token";
    process.env.POLAR_PRODUCT_ID_MONTHLY = "prod_monthly_1";
    process.env.POLAR_PRODUCT_ID_YEARLY = "prod_yearly_1";
    delete process.env.POLAR_API_URL;
    delete process.env.POLAR_SERVER;
    if (version === undefined) delete process.env.POLAR_API_VERSION;
    else process.env.POLAR_API_VERSION = version;
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      seen.push({ ...((init?.headers as Record<string, string> | undefined) ?? {}) });
      return new Response(JSON.stringify({ url: "https://polar.sh/checkout/x", current_period_end: "2026-11-24T00:00:00Z" }), {
        status: 200,
      });
    }) as typeof fetch;
    try {
      await run();
      return seen;
    } finally {
      globalThis.fetch = realFetch;
      process.env = env;
    }
  }

  it("defaults to 2026-10", () => {
    assert.equal(POLAR_API_VERSION_DEFAULT, "2026-10");
  });

  it("checkout sends Polar-Version and keeps the token", async () => {
    const seen = await headersFor(() =>
      createPolarCheckout({ email: "a@b.co", userId: "u1", successUrl: "https://stomplab.app/upgrade?ok=1", interval: "month" }),
    );
    assert.ok(seen.length >= 1);
    for (const h of seen) {
      assert.equal(h["Polar-Version"], "2026-10");
      assert.equal(h.Authorization, "Bearer polar_test_token");
    }
  });

  it("subscription PATCH sends Polar-Version", async () => {
    const seen = await headersFor(() => resumePolarSubscription("sub_abc12345"));
    assert.equal(seen.length, 1);
    assert.equal(seen[0]["Polar-Version"], "2026-10");
  });

  it("POLAR_API_VERSION overrides the default, and a malformed value is ignored", async () => {
    const next = await headersFor(() => resumePolarSubscription("sub_abc12345"), "2027-01");
    assert.equal(next[0]["Polar-Version"], "2027-01");
    const bad = await headersFor(() => resumePolarSubscription("sub_abc12345"), "latest");
    assert.equal(bad[0]["Polar-Version"], "2026-10");
    process.env.POLAR_API_VERSION = " 2027-01 ";
    assert.equal(polarApiVersion(), "2027-01");
    delete process.env.POLAR_API_VERSION;
    assert.equal(polarApiVersion(), "2026-10");
  });
});

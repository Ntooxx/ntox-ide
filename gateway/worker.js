// NTOX Credits Gateway — Cloudflare Worker (Pay-as-you-go Top-Up + Smart Margin Proxy)
// Keeps OPENROUTER_API_KEY strictly on the server (never inside NTOX.exe).
// Routes /v1/chat/completions, /v1/balance, /v1/checkout, and /v1/webhooks/stripe.

const MARKUP_MULTIPLIER = 1.25; // Transparent 25% margin over raw upstream token cost
const TOPUP_PACKS_EUR = {
  topup_10: { amountCents: 1000, creditUsd: 10.0, label: "NTOX Credits — €10 Top-Up" },
  topup_20: { amountCents: 2000, creditUsd: 20.0, label: "NTOX Credits — €20 Top-Up" },
  topup_50: { amountCents: 5000, creditUsd: 50.0, label: "NTOX Credits — €50 Top-Up" },
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Authorization, Content-Type, X-NTOX-Tier",
    },
  });
}

async function getUserRecord(env, token) {
  if (!token || !token.startsWith("ntox_")) return null;
  const raw = await env.NTOX_USERS.get(`tok:${token}`);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function saveUserRecord(env, token, record) {
  await env.NTOX_USERS.put(`tok:${token}`, JSON.stringify(record));
}

async function verifyStripeSignature(rawBody, sigHeader, secret) {
  if (!sigHeader || !secret) return false;
  const parts = Object.fromEntries(
    sigHeader.split(",").map((kv) => kv.split("=")),
  );
  if (!parts.t || !parts.v1) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sigBuf = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${parts.t}.${rawBody}`),
  );
  const expected = Array.from(new Uint8Array(sigBuf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  if (expected.length !== parts.v1.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= expected.charCodeAt(i) ^ parts.v1.charCodeAt(i);
  }
  return diff === 0;
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") return json({ ok: true }, 204);
    const url = new URL(request.url);
    const auth = request.headers.get("Authorization") || "";
    const token = auth.replace(/^Bearer\s+/i, "").trim();

    // 0. Mint a new NTOX token (email optional, starts at $0.00 balance)
    if (url.pathname === "/v1/signup" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const bytes = new Uint8Array(20);
      crypto.getRandomValues(bytes);
      const newToken =
        "ntox_" +
        Array.from(bytes)
          .map((b) => b.toString(16).padStart(2, "0"))
          .join("");
      const record = {
        balanceUsd: 0,
        plan: "payg",
        email: typeof body.email === "string" ? body.email.trim().slice(0, 120) : "",
        createdAt: new Date().toISOString(),
      };
      await saveUserRecord(env, newToken, record);
      return json({ ok: true, token: newToken, balanceUsd: 0, tier: "payg" }, 201);
    }

    // 1. Check User Balance
    if (url.pathname === "/v1/balance" && request.method === "GET") {
      const user = await getUserRecord(env, token);
      if (!user) return json({ ok: false, error: "INVALID_NTOX_TOKEN" }, 401);
      return json({
        ok: true,
        balanceUsd: Number((user.balanceUsd || 0).toFixed(4)),
        tier: user.plan || "payg",
        data: [{ id: "ntox-auto" }, { id: "ntox-eco" }, { id: "ntox-balanced" }, { id: "ntox-high" }],
      });
    }

    // 2. Create Stripe Checkout Session for €10 / €20 / €50 Top-Up
    if (url.pathname === "/v1/checkout" && request.method === "POST") {
      const user = await getUserRecord(env, token);
      if (!user) return json({ ok: false, error: "INVALID_NTOX_TOKEN" }, 401);
      const body = await request.json().catch(() => ({}));
      const pack = TOPUP_PACKS_EUR[body.packId] || TOPUP_PACKS_EUR.topup_10;
      const form = new URLSearchParams({
        mode: "payment",
        success_url: `${env.SITE_URL || "https://ntox.dev"}/?topup=success`,
        cancel_url: `${env.SITE_URL || "https://ntox.dev"}/?topup=canceled`,
        "line_items[0][price_data][currency]": "eur",
        "line_items[0][price_data][unit_amount]": String(pack.amountCents),
        "line_items[0][price_data][product_data][name]": pack.label,
        "line_items[0][quantity]": "1",
        "metadata[ntox_token]": token,
        "metadata[credit_usd]": String(pack.creditUsd),
      });
      const stripeRes = await fetch(
        "https://api.stripe.com/v1/checkout/sessions",
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`,
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: form.toString(),
        },
      );
      const session = await stripeRes.json();
      if (!stripeRes.ok) {
        return json({ ok: false, error: session?.error?.message || "STRIPE_ERROR" }, 502);
      }
      return json({ ok: true, checkoutUrl: session.url, sessionId: session.id });
    }

    // 3. Stripe Webhook — Credits user balance automatically after payment
    if (url.pathname === "/v1/webhooks/stripe" && request.method === "POST") {
      const rawBody = await request.text();
      const sig = request.headers.get("stripe-signature") || "";
      const valid = await verifyStripeSignature(
        rawBody,
        sig,
        env.STRIPE_WEBHOOK_SECRET,
      );
      if (!valid) return json({ ok: false, error: "INVALID_SIGNATURE" }, 400);
      const event = JSON.parse(rawBody);
      if (event.id) {
        const seenKey = `evt:${event.id}`;
        if (await env.NTOX_USERS.get(seenKey)) {
          return json({ ok: true, received: true, duplicate: true });
        }
        await env.NTOX_USERS.put(seenKey, "1", { expirationTtl: 60 * 60 * 24 * 7 });
      }
      if (event.type === "checkout.session.completed") {
        const meta = event.data?.object?.metadata || {};
        const userTok = meta.ntox_token;
        const addUsd = Number(meta.credit_usd || 0);
        if (userTok && addUsd > 0) {
          const user = (await getUserRecord(env, userTok)) || { balanceUsd: 0 };
          user.balanceUsd = Number(((user.balanceUsd || 0) + addUsd).toFixed(4));
          await saveUserRecord(env, userTok, user);
        }
      }
      return json({ ok: true, received: true });
    }

    // 4. Streaming Chat Completions Proxy (deducts upstream usage.cost * 1.25)
    if (url.pathname === "/v1/chat/completions" && request.method === "POST") {
      const user = await getUserRecord(env, token);
      if (!user) return json({ ok: false, error: "INVALID_NTOX_TOKEN" }, 401);
      if ((user.balanceUsd || 0) <= 0.001) {
        return json(
          {
            ok: false,
            error: "INSUFFICIENT_CREDITS",
            message: "Your NTOX Credits balance is $0.00. Top up €10/€20 or switch to BYOK/Ollama.",
          },
          402,
        );
      }

      let payloadObj = null;
      try {
        payloadObj = JSON.parse(await request.text());
      } catch {
        return json({ ok: false, error: "INVALID_JSON" }, 400);
      }
      if (payloadObj.stream === true) {
        payloadObj.stream_options = {
          ...(payloadObj.stream_options || {}),
          include_usage: true,
        };
      }
      const payload = JSON.stringify(payloadObj);
      const upstream = await fetch(
        "https://openrouter.ai/api/v1/chat/completions",
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${env.OPENROUTER_API_KEY}`,
            "Content-Type": "application/json",
            "X-Title": "NTOX Credits Gateway",
          },
          body: payload,
        },
      );

      if (!upstream.ok || !upstream.body) {
        return new Response(upstream.body, {
          status: upstream.status,
          headers: { "Content-Type": upstream.headers.get("Content-Type") || "application/json" },
        });
      }

      // Tee the SSE stream so the user gets zero-buffer streaming while we read usage.cost
      const [clientStream, meterStream] = upstream.body.tee();
      ctx.waitUntil(
        (async () => {
          try {
            const text = await new Response(meterStream).text();
            const matches = [...text.matchAll(/"cost"\s*:\s*([0-9.]+)/g)];
            const rawCost = matches.length
              ? Number(matches[matches.length - 1][1])
              : 0;
            if (rawCost > 0) {
              const billed = rawCost * MARKUP_MULTIPLIER;
              const fresh = await getUserRecord(env, token);
              if (fresh) {
                fresh.balanceUsd = Math.max(
                  0,
                  Number(((fresh.balanceUsd || 0) - billed).toFixed(6)),
                );
                await saveUserRecord(env, token, fresh);
              }
            }
          } catch {}
        })(),
      );

      return new Response(clientStream, {
        status: upstream.status,
        headers: {
          "Content-Type": upstream.headers.get("Content-Type") || "text/event-stream",
          "Cache-Control": "no-cache",
        },
      });
    }

    return json({ ok: false, error: "NOT_FOUND" }, 404);
  },
};

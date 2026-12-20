#!/usr/bin/env node
/**
 * Posts OKX 4h candles to the trading bot, from a GitHub Actions runner.
 *
 * Why this exists: OKX refuses the bot's Cloudflare address on the candle
 * endpoints (HTTP 429, code 50011), and a refused close costs a trading decision.
 * A runner on GitHub's network asks from a different address, so the bot gets the
 * same candles from the same exchange and the strategy never sees a difference.
 *
 * Identity: the job asks GitHub for a signed OIDC token and sends it with every
 * post. The bot verifies that signature, the repository and the branch. There is
 * no shared secret anywhere - nothing to generate, store, paste or leak.
 *
 * Usage:
 *   node feed.js              post every pinned pair once
 *   node feed.js --probe      print where this runner is and whether OKX answers
 *   node feed.js --pair BTC-USDT-SWAP
 *
 * Locally, without Actions, it falls back to the shared-secret mode when
 * FEED_SECRET and FEED_WORKER_URL are set, so the same file works on a VPS.
 */

import crypto from "node:crypto";

const WORKER_URL = String(process.env.FEED_WORKER_URL || "https://okx-telegram-trader2.abzez87.workers.dev").replace(/\/+$/, "");
const AUDIENCE = process.env.FEED_AUDIENCE || "okx-candle-feed";
const SECRET = process.env.FEED_SECRET || "";
const OKX_HOSTS = ["https://www.okx.com", "https://openapi.okx.com"];
const CANDLE_LIMIT = 300;
const BAR = "4H";
const DEFAULT_PAIRS = [
  "BTC-USDT-SWAP", "ETH-USDT-SWAP", "XRP-USDT-SWAP", "LINK-USDT-SWAP",
  "ADA-USDT-SWAP", "DOGE-USDT-SWAP", "SOL-USDT-SWAP", "BNB-USDT-SWAP"
];

const PROBE = process.argv.includes("--probe");
const single = (() => {
  const index = process.argv.indexOf("--pair");
  return index === -1 ? null : process.argv[index + 1];
})();

async function oidcToken() {
  const url = process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const bearer = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!url || !bearer) return null;
  const response = await fetch(url + "&audience=" + encodeURIComponent(AUDIENCE), {
    headers: { authorization: "Bearer " + bearer },
    signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) throw new Error("OIDC token request failed: HTTP " + response.status);
  const body = await response.json();
  if (!body?.value) throw new Error("OIDC token request returned no value");
  return body.value;
}

function hmacHeaders(bodyText) {
  const ts = String(Date.now());
  const bodySha = crypto.createHash("sha256").update(bodyText).digest("hex");
  const sig = crypto.createHmac("sha256", SECRET).update(ts + "\n" + bodySha).digest("hex");
  return { "x-feed-ts": ts, "x-feed-sig": sig };
}

async function readInfo() {
  const response = await fetch(WORKER_URL + "/api/candle-feed", {
    headers: { accept: "application/json" }, signal: AbortSignal.timeout(20000)
  });
  const text = await response.text();
  if (!response.ok) throw new Error("bot HTTP " + response.status + " " + text.slice(0, 100));
  return JSON.parse(text);
}

async function fetchCandles(instId) {
  const query = "/api/v5/market/candles?instId=" + encodeURIComponent(instId) +
    "&bar=" + BAR + "&limit=" + CANDLE_LIMIT;
  let last = "";
  for (const host of OKX_HOSTS) {
    try {
      const response = await fetch(host + query, {
        headers: { accept: "application/json" }, signal: AbortSignal.timeout(20000)
      });
      const text = await response.text();
      if (!response.ok) { last = host + " HTTP " + response.status; continue; }
      let body = null;
      try { body = JSON.parse(text); } catch { last = host + " not JSON"; continue; }
      if (String(body?.code) !== "0") {
        last = host + " code " + body?.code + " " + String(body?.msg || "").slice(0, 40);
        continue;
      }
      const rows = Array.isArray(body?.data) ? body.data : [];
      if (rows.length < 2) { last = host + " " + rows.length + " rows"; continue; }
      return { rows, host };
    } catch (error) {
      last = host + " " + String(error?.name || error).slice(0, 40);
    }
  }
  throw new Error("OKX refused: " + last);
}

async function post(instId, rows, token) {
  const bodyText = JSON.stringify({ instId, bar: BAR, rows, fetchedAt: Date.now() });
  const headers = { "content-type": "application/json" };
  if (token) headers.authorization = "Bearer " + token;
  else if (SECRET) Object.assign(headers, hmacHeaders(bodyText));
  const response = await fetch(WORKER_URL + "/api/candle-feed", {
    method: "POST", headers, body: bodyText, signal: AbortSignal.timeout(25000)
  });
  const text = await response.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch {}
  if (!response.ok) throw new Error("bot HTTP " + response.status + " " + String(parsed?.error || text).slice(0, 90));
  return parsed;
}

function newest(rows) {
  const times = rows.map(row => Number(row?.[0])).filter(Number.isFinite);
  return times.length ? new Date(Math.max(...times)).toISOString().slice(0, 16) + "Z" : "?";
}

async function probe() {
  console.log("runner egress: " + (await fetch("https://api.ipify.org").then(r => r.text()).catch(() => "?")));
  for (const host of OKX_HOSTS.concat(["https://aws.okx.com"])) {
    for (const path of ["/api/v5/market/candles", "/api/v5/market/history-candles"]) {
      const url = host + path + "?instId=BTC-USDT-SWAP&bar=4H&limit=5";
      try {
        const started = Date.now();
        const response = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(20000) });
        const text = await response.text();
        console.log(host.padEnd(26) + path.padEnd(30) + "HTTP " + response.status + " " +
          (Date.now() - started) + "ms " + text.slice(0, 90));
      } catch (error) {
        console.log(host.padEnd(26) + path.padEnd(30) + "FAILED " + String(error?.name || error));
      }
    }
  }
}

async function main() {
  if (PROBE) { await probe(); return 0; }

  const info = await readInfo();
  if (info.enabled !== true) {
    console.log("the bot reports the feed as disabled; nothing to do. " + JSON.stringify(info));
    return 0;
  }
  const pairs = single ? [single] : (Array.isArray(info.pairs) && info.pairs.length ? info.pairs : DEFAULT_PAIRS);

  let token = null;
  try { token = await oidcToken(); } catch (error) {
    console.error("OIDC: " + error.message);
    return 1;
  }
  if (!token && !SECRET) {
    console.error("No OIDC token and no FEED_SECRET: the bot will refuse every post. Is permissions: id-token: write set?");
    return 1;
  }

  const failures = [];
  for (const instId of pairs) {
    try {
      const { rows, host } = await fetchCandles(instId);
      const result = await post(instId, rows, token);
      console.log("sent " + instId.padEnd(18) + rows.length + " rows via " + host.replace("https://", "") +
        " newest " + newest(rows) + " stored " + result?.stored + " via " + result?.via);
    } catch (error) {
      failures.push(instId);
      console.log("FAILED " + instId.padEnd(16) + String(error?.message || error).slice(0, 120));
    }
    await new Promise(resolve => setTimeout(resolve, 300));
  }
  console.log("summary: " + (pairs.length - failures.length) + "/" + pairs.length + " pairs posted" +
    (failures.length ? ", failed " + failures.join(",") : ""));
  return failures.length ? 1 : 0;
}

main().then(code => process.exit(code)).catch(error => {
  console.error("fatal: " + String(error?.message || error));
  process.exit(1);
});

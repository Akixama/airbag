// Read-only access to Hyperliquid's public info API.
const API = process.env.HL_API_URL || "https://api.hyperliquid.xyz/info";

async function info(body) {
  const res = await fetch(API, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Hyperliquid ${body.type} failed: ${res.status}`);
  return res.json();
}

/**
 * Map of Hyperliquid asset id -> { coin, dex }.
 * Main dex assets use their index. Builder-deployed (HIP-3) dexes use
 * 100000 + dexIndex * 10000 + index, e.g. xyz:NVDA.
 */
async function loadAssets() {
  const map = new Map();
  const dexs = await info({ type: "perpDexs" });
  for (let d = 0; d < dexs.length; d++) {
    const dex = d === 0 ? null : dexs[d] && dexs[d].name;
    if (d !== 0 && !dex) continue;
    const meta = await info(dex ? { type: "meta", dex } : { type: "meta" });
    meta.universe.forEach((a, i) => {
      map.set(d === 0 ? i : 100000 + d * 10000 + i, { coin: a.name, dex });
    });
  }
  return map;
}

async function mids(dex) {
  return info(dex ? { type: "allMids", dex } : { type: "allMids" });
}

/** Open positions of `user` on one dex, keyed by coin. */
async function positions(user, dex) {
  const s = await info(dex ? { type: "clearinghouseState", user, dex } : { type: "clearinghouseState", user });
  const out = new Map();
  for (const ap of s.assetPositions || []) {
    const p = ap.position;
    out.set(p.coin, {
      coin: p.coin,
      szi: Number(p.szi),
      marginUsed: Number(p.marginUsed),
      liquidationPx: p.liquidationPx == null ? null : Number(p.liquidationPx),
    });
  }
  return out;
}

/** Liquidation events for `user` since `startMs`. */
async function liquidations(user, startMs) {
  const rows = await info({ type: "userNonFundingLedgerUpdates", user, startTime: startMs });
  return rows
    .filter((r) => r.delta && r.delta.type === "liquidation")
    .map((r) => ({
      time: Math.floor(r.time / 1000),
      hash: r.hash,
      positions: (r.delta.liquidatedPositions || []).map((p) => ({ coin: p.coin, szi: Number(p.szi) })),
    }));
}

/** Typical hourly move over the last 7 days, in basis points (stdev of hourly log returns). */
const volCache = new Map();
async function hourlyVolBps(coin) {
  const hit = volCache.get(coin);
  if (hit && Date.now() - hit.at < 3600_000) return hit.bps;
  const end = Date.now();
  const candles = await info({
    type: "candleSnapshot",
    req: { coin, interval: "1h", startTime: end - 7 * 86400_000, endTime: end },
  });
  const closes = candles.map((c) => Number(c.c)).filter((x) => x > 0);
  const rets = [];
  for (let i = 1; i < closes.length; i++) rets.push(Math.log(closes[i] / closes[i - 1]));
  if (rets.length < 24) throw new Error(`Not enough candles for ${coin}`);
  const mu = rets.reduce((a, b) => a + b, 0) / rets.length;
  const sd = Math.sqrt(rets.reduce((a, r) => a + (r - mu) ** 2, 0) / (rets.length - 1));
  const bps = Math.round(sd * 10_000);
  volCache.set(coin, { bps, at: Date.now() });
  return bps;
}

module.exports = { info, loadAssets, mids, positions, liquidations, hourlyVolBps };

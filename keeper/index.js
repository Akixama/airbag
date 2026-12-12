// Airbag keeper: every minute it reads Hyperliquid and keeps AirbagCover up to date.
//   1. Reports liquidations that happened during a paid hour (before charging, so they can't be missed).
//   2. Closes cover whose position is gone without a liquidation.
//   3. Charges the next hour for cover that is due.
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const hl = require("./hl");

loadEnv(path.join(__dirname, process.env.ENV_FILE || ".env"));
const { RPC_URL, KEEPER_KEY, COVER_ADDRESS } = process.env;
const DRY_RUN = process.env.DRY_RUN === "1";
const INTERVAL = Number(process.env.INTERVAL_SECONDS || 60) * 1000;
const STATE_FILE = path.join(__dirname, process.env.STATE_FILE || "state.json");
const NO_LIQ_DIST_BPS = 5000; // cross-margin positions with no liquidation price: treat as 50% away
const MIN_VOL_BPS = 5; // contract minimum

const ABI = [
  "function nextId() view returns (uint256)",
  "function covers(uint256) view returns (address owner, uint32 asset, bool isLong, bool overCap, uint8 status, uint16 coverBps, uint64 start, uint64 coveredFrom, uint64 coveredUntil, uint64 nextChargeAt, uint128 amount, uint128 maxPremium, uint128 balance)",
  "function refUsed(bytes32) view returns (bool)",
  "function charge(uint256 id, uint256 distBps, uint256 volBps, uint256 margin)",
  "function closePosition(uint256 id)",
  "function reportLiquidations((uint256 id, uint16 fractionBps, uint64 time, bytes32 ref)[] ls)",
];
const OPEN = 1n;

function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}
const log = (...a) => console.log(new Date().toISOString(), ...a);
const readState = () => (fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) : { sizes: {} });
const writeState = (s) => fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2));

/** Unique, checkable reference for one liquidation of one coin for one user. */
function liqRef(owner, hash, coin) {
  return ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["address", "string", "string"], [owner, hash, coin]));
}

function usdc6(x) {
  return ethers.parseUnits(Math.max(0, x).toFixed(6), 6);
}

async function main() {
  if (!RPC_URL || !COVER_ADDRESS || !KEEPER_KEY) throw new Error("Set RPC_URL, COVER_ADDRESS and KEEPER_KEY (see .env.example)");
  const provider = new ethers.JsonRpcProvider(RPC_URL);
  const wallet = new ethers.Wallet(KEEPER_KEY, provider);
  const cover = new ethers.Contract(COVER_ADDRESS, ABI, wallet);
  log(`Keeper ${wallet.address} watching ${COVER_ADDRESS}${DRY_RUN ? " (dry run)" : ""}`);

  let assets = await hl.loadAssets();
  let assetsAt = Date.now();
  const once = process.argv.includes("--once");

  for (;;) {
    try {
      if (Date.now() - assetsAt > 6 * 3600_000) {
        assets = await hl.loadAssets();
        assetsAt = Date.now();
      }
      await tick(cover, provider, assets);
    } catch (e) {
      log("Tick failed:", e.shortMessage || e.message);
    }
    if (once) break;
    await new Promise((r) => setTimeout(r, INTERVAL));
  }
}

async function send(label, fn) {
  if (DRY_RUN) {
    log(`[dry run] ${label}`);
    return;
  }
  const tx = await fn();
  log(`${label} -> ${tx.hash}`);
  await tx.wait();
}

async function tick(cover, provider, assets) {
  const now = Number((await provider.getBlock("latest")).timestamp);
  const state = readState();

  // open covers
  const n = Number(await cover.nextId());
  const open = [];
  for (let id = 1; id < n; id++) {
    const c = await cover.covers(id);
    if (c.status !== OPEN) continue;
    const a = assets.get(Number(c.asset));
    if (!a) {
      log(`Cover ${id}: unknown asset ${c.asset}, skipped`);
      continue;
    }
    open.push({ id, c, coin: a.coin, dex: a.dex, owner: c.owner });
  }
  if (!open.length) return;

  // Hyperliquid reads, one per owner and dex
  const posCache = new Map();
  const midCache = new Map();
  const liqCache = new Map();
  const getPos = async (owner, dex) => {
    const k = owner + "|" + dex;
    if (!posCache.has(k)) posCache.set(k, await hl.positions(owner, dex));
    return posCache.get(k);
  };
  const getMid = async (dex, coin) => {
    if (!midCache.has(dex)) midCache.set(dex, await hl.mids(dex));
    return Number(midCache.get(dex)[coin]);
  };

  // 1. liquidations during a paid hour
  const reports = [];
  const paidOut = new Set();
  for (const o of open) {
    const from = Number(o.c.coveredFrom);
    const until = Number(o.c.coveredUntil);
    if (until === 0) continue;
    if (!liqCache.has(o.owner)) liqCache.set(o.owner, await hl.liquidations(o.owner, (from - 3600) * 1000));
    for (const ev of liqCache.get(o.owner)) {
      if (ev.time < from || ev.time > until || ev.time > now) continue;
      const hit = ev.positions.find((p) => p.coin === o.coin && (p.szi > 0) === o.c.isLong);
      if (!hit) continue;
      const ref = liqRef(o.owner, ev.hash, o.coin);
      if (await cover.refUsed(ref)) continue;
      const pos = (await getPos(o.owner, o.dex)).get(o.coin);
      const remaining = pos && (pos.szi > 0) === o.c.isLong ? Math.abs(pos.szi) : 0;
      const before = state.sizes[o.id] || Math.abs(hit.szi) + remaining;
      const fractionBps = remaining === 0 ? 10000 : Math.max(1, Math.min(10000, Math.round((Math.abs(hit.szi) / before) * 10000)));
      reports.push({ id: o.id, fractionBps, time: ev.time, ref });
      if (fractionBps === 10000) paidOut.add(o.id);
      log(`Cover ${o.id}: ${o.coin} liquidated at ${new Date(ev.time * 1000).toISOString()}, ${fractionBps / 100}% (hl ${ev.hash})`);
    }
  }
  if (reports.length) await send(`reportLiquidations(${reports.length})`, () => cover.reportLiquidations(reports));

  // 2 and 3. closes and hourly charges
  for (const o of open) {
    if (paidOut.has(o.id)) continue;
    try {
      const pos = (await getPos(o.owner, o.dex)).get(o.coin);
      const sameSide = pos && pos.szi !== 0 && (pos.szi > 0) === o.c.isLong;
      if (sameSide) state.sizes[o.id] = Math.abs(pos.szi);

      if (now < Number(o.c.start) || now < Number(o.c.nextChargeAt)) continue;

      if (!sameSide) {
        await send(`closePosition(${o.id}) ${o.coin} position is gone`, () => cover.closePosition(o.id));
        delete state.sizes[o.id];
        continue;
      }

      const mark = await getMid(o.dex, o.coin);
      if (!(mark > 0)) throw new Error(`no price for ${o.coin}`);
      let distBps = NO_LIQ_DIST_BPS;
      if (pos.liquidationPx != null) {
        const d = o.c.isLong ? mark - pos.liquidationPx : pos.liquidationPx - mark;
        distBps = Math.max(0, Math.round((d / mark) * 10_000));
      }
      const volBps = Math.max(MIN_VOL_BPS, await hl.hourlyVolBps(o.coin));
      const margin = usdc6(pos.marginUsed);
      await send(`charge(${o.id}) ${o.coin} dist ${distBps}bps vol ${volBps}bps margin $${pos.marginUsed.toFixed(2)}`, () =>
        cover.charge(o.id, distBps, volBps, margin)
      );
    } catch (e) {
      log(`Cover ${o.id}: ${e.shortMessage || e.message}`);
    }
  }
  writeState(state);
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
}

module.exports = { tick, liqRef };

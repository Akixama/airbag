// Local end-to-end setup for the keeper (run against `npx hardhat node`):
//   npx hardhat run scripts/local-e2e.js --network localhost
// Deploys everything with a mock USDC, then buys two covers:
//   1. for a real Hyperliquid account that holds open positions (impersonated locally), so the keeper charges it
//   2. for an address with no Hyperliquid positions, so the keeper closes it
// Then skips the 15 minute wait. Local chain only.
const { ethers, network } = require("hardhat");

const HL = "https://api.hyperliquid.xyz/info";
const info = (b) => fetch(HL, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b) }).then((r) => r.json());
const CANDIDATES = ["0x2e3d94f0562703b25c83308a05046ddaf9a8dd14", "0xdfc24b077bc1425ad1dea75bcb6f8158e10df303"];

async function main() {
  if (network.name !== "localhost") throw new Error("Run with --network localhost");
  const [keeper, lp, empty] = await ethers.getSigners();
  const U = (n) => ethers.parseUnits(String(n), 6);

  const usdc = await (await ethers.getContractFactory("MockUSDC")).deploy();
  const pool = await (await ethers.getContractFactory("AirbagPool")).deploy(usdc, keeper);
  const cover = await (await ethers.getContractFactory("AirbagCover")).deploy(usdc, pool, keeper, keeper, keeper, keeper);
  await pool.setCover(cover);
  await usdc.mint(lp, U(1_000_000));
  await usdc.connect(lp).approve(pool, ethers.MaxUint256);
  await pool.connect(lp).deposit(U(1_000_000), lp);

  // a real Hyperliquid account with an open position
  const meta = await info({ type: "meta" });
  let trader, pos;
  const recent = await info({ type: "recentTrades", coin: "HYPE" });
  const traders = [...new Set(recent.flatMap((t) => t.users || []))].slice(0, 20);
  for (const a of [...CANDIDATES, ...traders]) {
    const s = await info({ type: "clearinghouseState", user: a });
    const p = (s.assetPositions || []).map((x) => x.position).find((p) => Number(p.marginUsed) > 10 && p.liquidationPx);
    if (p) { trader = a; pos = p; break; }
  }
  if (!trader) throw new Error("No candidate account has an open position right now");
  const asset = meta.universe.findIndex((u) => u.name === pos.coin);
  const isLong = Number(pos.szi) > 0;
  const margin = U(Number(pos.marginUsed).toFixed(6));

  await network.provider.request({ method: "hardhat_impersonateAccount", params: [trader] });
  await network.provider.send("hardhat_setBalance", [trader, "0x56BC75E2D63100000"]);
  const t = await ethers.getSigner(trader);
  await usdc.mint(trader, U(100_000));
  await usdc.connect(t).approve(cover, ethers.MaxUint256);
  await cover.connect(t).buyCover(asset, isLong, 2500, margin, U(100_000), U(50_000));
  console.log(`Cover 1: ${trader} ${pos.coin} ${isLong ? "long" : "short"} margin $${Number(pos.marginUsed).toFixed(2)} liqPx ${pos.liquidationPx}`);

  await usdc.mint(empty, U(1000));
  await usdc.connect(empty).approve(cover, ethers.MaxUint256);
  await cover.connect(empty).buyCover(0, true, 5000, U(1000), U(100), U(100));
  console.log(`Cover 2: ${empty.address} BTC long (no Hyperliquid position)`);

  await network.provider.send("evm_increaseTime", [16 * 60]);
  await network.provider.send("evm_mine");
  console.log(`COVER_ADDRESS=${await cover.getAddress()}`);
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});

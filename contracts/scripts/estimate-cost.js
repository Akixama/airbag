// What does going live on Elysium mainnet cost in gas?
// Deploys on Hardhat's in-process chain to measure gas, then prices it with Elysium's live gas price
// and the live HYPE price from Hyperliquid.   npx hardhat run scripts/estimate-cost.js
const { ethers } = require("hardhat");

async function rpc(url, method, params = []) {
  const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  return (await r.json()).result;
}

async function main() {
  const [owner, keeper, user] = await ethers.getSigners();
  const gas = {};
  const track = async (label, p) => { const tx = await p; const rc = await (tx.deploymentTransaction ? tx.deploymentTransaction() : tx).wait(); gas[label] = Number(rc.gasUsed); return tx; };

  const usdc = await (await ethers.getContractFactory("MockUSDC")).deploy();
  const pool = await track("Deploy AirbagPool", (await ethers.getContractFactory("AirbagPool")).deploy(usdc, owner));
  const cover = await track("Deploy AirbagCover", (await ethers.getContractFactory("AirbagCover")).deploy(usdc, pool, owner, keeper, owner, owner));
  await track("Link pool to cover", pool.setCover(cover));

  await usdc.mint(owner, 10n ** 12n); await usdc.mint(user, 10n ** 12n);
  await usdc.approve(pool, ethers.MaxUint256); await usdc.connect(user).approve(cover, ethers.MaxUint256);
  await track("LP deposit (approve not included)", pool.deposit(10n ** 10n, owner));
  await track("Buy cover", cover.connect(user).buyCover(159, true, 5000, 2000n * 10n ** 6n, 5n * 10n ** 6n, 25n * 10n ** 6n));
  await ethers.provider.send("evm_increaseTime", [16 * 60]); await ethers.provider.send("evm_mine");
  await track("Keeper: one hourly charge", cover.connect(keeper).charge(1, 1500, 96, 2000n * 10n ** 6n));

  const gasPrice = BigInt(await rpc("https://rpc.elysium.kinetiq.xyz", "eth_gasPrice"));
  const mids = await (await fetch("https://api.hyperliquid.xyz/info", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "allMids" }) })).json();
  const hype = Number(mids.HYPE);
  console.log(`Elysium gas price ${Number(gasPrice) / 1e9} gwei, HYPE $${hype}\n`);
  let deploy = 0;
  for (const [k, g] of Object.entries(gas)) {
    const h = (g * Number(gasPrice)) / 1e18;
    if (k.startsWith("Deploy") || k.startsWith("Link")) deploy += h;
    console.log(`${k.padEnd(34)} ${String(g).padStart(9)} gas  ${h.toFixed(8)} HYPE  $${(h * hype).toFixed(5)}`);
  }
  console.log(`\nGoing live (deploy + link): ${deploy.toFixed(8)} HYPE = $${(deploy * hype).toFixed(4)}`);
  const perCharge = (gas["Keeper: one hourly charge"] * Number(gasPrice)) / 1e18;
  console.log(`Keeper, 100 covers charged every hour for 30 days: $${(perCharge * 100 * 24 * 30 * hype).toFixed(2)}`);
}

main().catch((e) => { console.error(e); process.exitCode = 1; });

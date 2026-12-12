// Deploys AirbagPool and AirbagCover and links them.
//
// Local test run:   npm run deploy:local          (deploys a mock USDC too)
// Elysium:          npm run deploy:elysium        (needs the env vars below)
//
//   USDC_ADDRESS   USDC token on Elysium
//   OWNER          admin address, ideally a multisig (defaults to the deployer)
//   KEEPER         address of the keeper bot
//   BUYBACK        address that receives 10% of premiums for $AIRBAG buybacks
//   OPS            address that receives 10% of premiums (your cut)
const { ethers, network } = require("hardhat");

async function main() {
  const [deployer] = await ethers.getSigners();
  const env = process.env;
  const local = network.name === "hardhat" || network.name === "localhost";
  const testnet = network.name === "elysiumTestnet";
  const free = local || testnet; // fake money: mock USDC, deployer fills every role

  let usdc = testnet ? env.TESTNET_USDC_ADDRESS : env.USDC_ADDRESS;
  if (!usdc) {
    if (!free) throw new Error("Set USDC_ADDRESS to Elysium's USDC");
    const mock = await (await ethers.getContractFactory("MockUSDC")).deploy();
    await mock.waitForDeployment();
    usdc = await mock.getAddress();
    console.log("MockUSDC (test money)", usdc);
  }
  const owner = (!testnet && env.OWNER) || deployer.address;
  const keeper = (!testnet && env.KEEPER) || (free ? deployer.address : null);
  const buyback = (!testnet && env.BUYBACK) || (free ? deployer.address : null);
  const ops = (!testnet && env.OPS) || (free ? deployer.address : null);
  if (!keeper || !buyback || !ops) throw new Error("Set KEEPER, BUYBACK and OPS");

  console.log(`Network ${network.name}, deployer ${deployer.address}`);

  // Deployer owns the pool until the cover contract is linked, then hands it over.
  const pool = await (await ethers.getContractFactory("AirbagPool")).deploy(usdc, deployer.address);
  await pool.waitForDeployment();
  const cover = await (await ethers.getContractFactory("AirbagCover")).deploy(
    usdc, await pool.getAddress(), owner, keeper, buyback, ops
  );
  await cover.waitForDeployment();
  await (await pool.setCover(await cover.getAddress())).wait();
  if (owner.toLowerCase() !== deployer.address.toLowerCase()) {
    await (await pool.transferOwnership(owner)).wait();
    console.log(`Pool ownership offered to ${owner}: call acceptOwnership() from that address`);
  }

  console.log("AirbagPool ", await pool.getAddress());
  console.log("AirbagCover", await cover.getAddress());

  // Point the website at the new contracts (config.js for Elysium, config.local.js for a local chain).
  if (network.name !== "hardhat") {
    const fs = require("fs");
    const path = require("path");
    const dir = path.join(__dirname, "../../airbag/airbag-cover");
    const fromBlock = (await pool.deploymentTransaction().wait()).blockNumber;
    // Hyperliquid asset ids for the markets the site lists (testnet uses Hyperliquid testnet ids)
    const hlApi = testnet || local ? "https://api.hyperliquid-testnet.xyz/info" : "https://api.hyperliquid.xyz/info";
    const info = (b) => fetch(hlApi, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b) }).then((r) => r.json());
    const want = { BTC: "BTC", ETH: "ETH", SOL: "SOL", HYPE: "HYPE", NVDA: "xyz:NVDA", SP500: "xyz:SP500", GOLD: "xyz:GOLD" };
    const assets = {};
    const dexs = await info({ type: "perpDexs" });
    for (let d = 0; d < dexs.length; d++) {
      const dex = d === 0 ? null : dexs[d] && dexs[d].name;
      if (d !== 0 && dex !== "xyz") continue;
      const meta = await info(dex ? { type: "meta", dex } : { type: "meta" });
      meta.universe.forEach((a, i) => {
        for (const k in want) if (want[k] === a.name) assets[k] = d === 0 ? i : 100000 + d * 10000 + i;
      });
    }
    const cfg = {
      chainId: Number((await ethers.provider.getNetwork()).chainId),
      chainName: local ? "Local test chain" : testnet ? "Elysium testnet" : "Elysium",
      rpc: local ? "http://127.0.0.1:8545" : testnet ? "https://testnet-rpc.elysium.kinetiq.xyz" : env.SITE_RPC_URL || "https://rpc.elysium.kinetiq.xyz",
      explorer: local ? "" : testnet ? "https://elysium.kinetiq.xyz/testnet-explorer" : "https://elysium.kinetiq.xyz/explorer",
      testnet: free,
      hlApi,
      assets,
      usdc,
      pool: await pool.getAddress(),
      cover: await cover.getAddress(),
      fromBlock,
    };
    const file = path.join(dir, local ? "config.local.js" : "config.js");
    fs.writeFileSync(file, `// Written by contracts/scripts/deploy.js on ${new Date().toISOString()}\nwindow.AIRBAG = ${JSON.stringify(cfg, null, 2)};\n`);
    console.log(`Site config written to ${path.relative(process.cwd(), file)}`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});

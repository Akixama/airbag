// Load contracts/.env and .env.testnet if present (no extra dependency).
for (const f of [".env", ".env.testnet"]) {
  const fs = require("fs"), p = require("path").join(__dirname, f);
  if (fs.existsSync(p)) for (const l of fs.readFileSync(p, "utf8").split(/\r?\n/)) {
    const m = l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && m[2] && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
}
require("@nomicfoundation/hardhat-ethers");
require("@nomicfoundation/hardhat-chai-matchers");

// Elysium settings come from the environment, never from this file:
//   ELYSIUM_RPC_URL     RPC endpoint for Elysium
//   ELYSIUM_CHAIN_ID    chain id (optional, checked by Hardhat if set)
//   DEPLOYER_KEY        private key of the deploying wallet
const { ELYSIUM_RPC_URL, ELYSIUM_CHAIN_ID, DEPLOYER_KEY } = process.env;

module.exports = {
  solidity: {
    version: "0.8.24",
    settings: { optimizer: { enabled: true, runs: 200 }, evmVersion: "cancun" },
  },
  networks: {
    hardhat: {},
    // Free testnet: test HYPE from elysium.kinetiq.xyz/testnet-faucet, mock USDC deployed by the script.
    elysiumTestnet: {
      url: process.env.ELYSIUM_TESTNET_RPC_URL || "https://testnet-rpc.elysium.kinetiq.xyz",
      chainId: 99801,
      accounts: process.env.TESTNET_KEY ? [process.env.TESTNET_KEY] : [],
    },
    ...(ELYSIUM_RPC_URL
      ? {
          elysium: {
            url: ELYSIUM_RPC_URL,
            chainId: ELYSIUM_CHAIN_ID ? Number(ELYSIUM_CHAIN_ID) : undefined,
            accounts: DEPLOYER_KEY ? [DEPLOYER_KEY] : [],
          },
        }
      : {}),
  },
};

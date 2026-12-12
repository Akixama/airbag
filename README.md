# Airbag

Airbag is liquidation cover for Hyperliquid perpetual futures, settled in USDC on Elysium. A trader pays an hourly premium for cover on a position. If the covered position is liquidated during a paid hour, a USDC pool pays the covered amount. Premiums are split 80% to the pool, 10% to $AIRBAG buybacks, and 10% to the team.

**The contracts are not audited.** Do not use them with real funds without an independent security audit.

## Project layout

- `airbag/airbag-cover/` — static website (`index.html` and `config.js`), deployed at [airbag-cover.vercel.app](https://airbag-cover.vercel.app).
- `airbag/index.html` — older single-file site preview.
- `contracts/` — Hardhat project with `AirbagPool.sol`, `AirbagCover.sol`, `PremiumMath.sol`, tests, and deploy scripts. See the [contracts README](contracts/README.md).
- `keeper/` — Node bot that reads Hyperliquid data and calls the Elysium contracts. See the [keeper README](keeper/README.md).
- `brand/` — logo and X banner PNGs, plus the HTML used to render them.

The deploy script writes contract addresses to `airbag/airbag-cover/config.js`, so keep the folder layout as it is.

## Run

### Contracts

```bash
cd contracts
npm install --legacy-peer-deps
npm test
npm run deploy:elysium
```

Set the Elysium RPC, chain ID, contract addresses, and deployer key before deploying; see the [contracts README](contracts/README.md). Keep private keys out of Git.

### Keeper

```bash
cd keeper
npm install
npm run dry
npm start
```

Configure the keeper's `.env` from `.env.example` before running it. See the [keeper README](keeper/README.md) for its settings and behavior.

### Website

The site is static. To deploy it to Vercel:

```bash
cd airbag/airbag-cover
npx vercel deploy --prod
```

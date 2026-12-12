# Airbag contracts

Liquidation cover for Hyperliquid perps, paid in USDC on Elysium.

| Contract | What it does |
|---|---|
| `AirbagPool` | USDC vault (ERC-4626, shares are `abUSDC`). LPs earn 80% of premiums and fund payouts. |
| `AirbagCover` | Traders buy cover, the keeper charges each hour and reports liquidations, the pool pays. |
| `PremiumMath` | The hourly price. Same model as the website. |

## Rules in the code

- Cover pays 25, 50 or 75% of margin, at most $25,000 per position, one cover per position and side.
- Cover only applies to your own address. Hyperliquid and Elysium use the same address.
- Cover starts 15 minutes after buying.
- Every hour the keeper sends distance to liquidation, the market's typical hourly move and the current margin. The contract prices the hour as follows:
  - **Over your cap:** the hour is skipped and not charged.
  - **More than your balance:** cover closes.
  - **Otherwise:** the hour is charged and split 80% pool, 10% buyback, 10% ops.
- A liquidation during a paid hour pays the cover amount. A partial liquidation pays the same share. Each Hyperliquid reference pays once.
- The pool promises at most 40% of itself to open cover (the owner can set up to 80%). If one batch of claims is larger than the pool, every claim is paid the same share.
- LP withdrawals:
  - You request a withdrawal and wait 24 hours, then have 48 hours to take it.
  - A withdrawal can't push open cover over the cap.
- Pausing stops new cover only. Charges, payouts, cancels and withdrawals keep working.

## Trust

Until Elysium contracts can read HyperCore directly, **the keeper is trusted**. It reports prices, margins and liquidations. The keeper should report liquidations before it charges the next hour, because only the last paid hour can be claimed. The keeper and owner should be separate wallets, and the owner should be a multisig.

**Not audited.** Get an audit before real money goes in.

## Commands

```
npm install --legacy-peer-deps
npm test
npm run deploy:local
```

### Deploying to Elysium

Set these environment variables, then run `npm run deploy:elysium`:

- `ELYSIUM_RPC_URL`
- `ELYSIUM_CHAIN_ID`
- `DEPLOYER_KEY`
- `USDC_ADDRESS`
- `OWNER`
- `KEEPER`
- `BUYBACK`
- `OPS`

Keep `DEPLOYER_KEY` in your own terminal or a `.env` that stays out of git. Never paste it anywhere.

The deploy script writes the new addresses into the website's `config.js`, which switches the site from preview to live. Redeploy the site after that (`npx vercel deploy --prod` in `airbag/airbag-cover`).

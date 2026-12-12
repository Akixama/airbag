# Airbag keeper

Every minute the keeper reads Hyperliquid's public API and updates `AirbagCover` on Elysium. Each run does three things, in this order:

1. **Liquidations:** if a covered position was liquidated during a paid hour, it calls `reportLiquidations`. The reference it sends is the Hyperliquid transaction hash, so anyone can check it.
2. **Closes:** if a covered position is gone and wasn't liquidated, it calls `closePosition`, which refunds the trader's balance.
3. **Charges:** for each cover that's due, it calls `charge` with:
   - the distance from mark price to liquidation price
   - the market's typical hourly move over the last 7 days
   - the position's current margin

## Run

```
npm install
copy .env.example .env      (then fill it in)
npm run dry                 one pass, logs what it would send, sends nothing
npm start                   runs every minute
```

The keeper wallet only needs a little HYPE for gas. It never holds user funds. Keep it separate from the owner wallet.

Run it somewhere that stays online, such as a small VPS with `pm2` or a Railway or Render worker. If it stops, nothing breaks:
- Hours just don't get charged, and no new hours are covered.
- Liquidations during the last paid hour can still be reported when it comes back.
- Report them before the next charge.

## Tested

- Hyperliquid reads were tested against the live API (assets, prices, positions, liquidation records, candles).
- End to end on a local chain: a real Hyperliquid BTC position was charged at its live distance and volatility, and a cover with no position was closed.
- The liquidation path was checked against a real liquidation record's format and by the contract tests. It hasn't run against a real covered liquidation yet.

# Early Surge — Pump.fun 6H Paper Bot Sprint

[![make.fun](https://img.shields.io/badge/make.fun-pump.fun%20replay-blue)](https://make.fun)
[![runtime](https://img.shields.io/badge/runtime-node22-brightgreen)](https://make.fun)
[![license](https://img.shields.io/badge/license-MIT-lightgrey)](https://make.fun)

A deterministic paper-trading bot for the Pump.fun 6H Paper Bot Sprint
(`u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8`): it trades 10 SOL of
paper money on a live 6-hour pump.fun bonding-curve replay, ranked by net PnL.

## Idea

Most pump.fun launches die within minutes, but the few that catch a real bid run
fast. Early Surge buys only launches whose opening tape already proves demand —
many trades, several distinct buyers, real SOL inflow, no creator dump, no bundled
create slot, no run-up chased — stakes a tiny fixed 0.03 SOL, and exits on a hair
trigger: bank at +50%, cut at -20%, trail once up 15%, never hold past 600 slots,
leave the moment the creator sells or the short-window flow turns negative.

## Files

- `main.ts` — entrypoint; the grader runs `node /bot/main.ts`.
- `strategy.ts` — the Early Surge strategy (entry screen, exits, top-ups, pacing).
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored byte for byte.
- `tools/` — offline backtest, simulator port, and parameter sweep (dev only;
  the bot never imports them).

## Dev backtest (frozen dev window, local engine port)

```
node tools/backtest.ts <kit dir> '{"maxAge":10,"minTrades":16,"maxRunup":1.1,"takeProfit":0.5,"stopLoss":0.2,"buySlipBps":500}'
```

Result: net **-0.0686 SOL**, 240 fills, 41 coins, 120 trips, 5 wins, max drawdown
0.69% — against a default-parameter baseline of -0.6707 SOL. The tuned config
trades far less, only the most-confirmed launches, and never chases a run-up.
Guardrails met: 41 distinct coins (min 20), 240 fills (min 200), drawdown well
under the 50% cap.

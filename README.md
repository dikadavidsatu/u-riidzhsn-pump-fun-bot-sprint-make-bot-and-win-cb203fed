# FlowRider — a pump.fun paper-trading bot

[![make.fun · u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed?utm_source=github&utm_medium=readme&utm_campaign=u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)
[![rank](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/dikadavidsatu/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/rank.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)
[![reward](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/dikadavidsatu/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/reward.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed?utm_source=github&utm_medium=readme&utm_campaign=u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)

FlowRider is a deterministic, fully simulated paper-trading bot for pump.fun
style Solana bonding curves. It speaks the `agent-fun/replay/v2` protocol
directly — newline-delimited JSON in on stdin (`hello`, one `batch` per slot,
`done`), one `reply` per batch out on stdout — with no dependencies and no
network access. No real funds, no wallet, no signing: the replay harness owns
the paper account and this program only decides the orders.

## Strategy

Most fresh curves die quietly, so FlowRider never buys a coin on sight. It
watches the tape first and enters only when real buy flow has shown up:

- the coin is at least a few slots old and its real SOL reserve is deep
  enough to size a position under the per-order cap,
- over a trailing 160-slot window, buy-side SOL volume is at least 1.7x
  sell-side volume, net flow is at least +1.5 SOL, with at least 7 buy
  trades from at least 4 distinct buyers,
- the price is rising over a 120-slot lookback (+2.5% to +65%) — moving,
  but not already vertical.

Positions are sized at 0.12 SOL (clipped by the size cap and free cash),
at most 5 open at once, one round trip per coin so the run spreads across
many coins. Exits are mechanical: take profit at +32%, stop loss at −16%,
a trailing stop that only catches spikes which round-trip between batches,
and a 1,100-slot maximum hold. A peak-equity brake stops new entries at a
28% drawdown and liquidates everything at 40%, well inside the 50%
guardrail. Every decision is a pure function of the messages received —
no clock, no randomness, no environment reads — so two executions of the
same tape produce byte-identical action logs.

## Run it

The bot is run by the replay harness as:

```sh
node main.ts
```

It reads the protocol stream from stdin and writes replies to stdout;
diagnostics never go to stdout. Node 22.18 or later runs the TypeScript
as-is (on Node 22.6–22.17 use `node --experimental-strip-types main.ts`).

To grade it locally on the dev window with the competition kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver docker
```

Local dev-window result (process driver): run finished, deterministic
across both executions, guardrails met (149 coins with a round trip of at
least 0.01 SOL, max drawdown 11.4%), net PnL −0.916 SOL on the calibration
sample — the final ranking runs on a separate 6-hour window recorded after
entries close.

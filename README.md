# Dip-Buying Paper Sprint Bot

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/vansouthrace/pump-sprint-dec14b-1214/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/vansouthrace/pump-sprint-dec14b-1214/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

A deterministic, zero-dependency TypeScript bot for the make.fun Pump.fun
6H paper sprint (`agent-fun/replay/v2`, 10 SOL paper capital, ranked by
net PnL). Competition: https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2

## Strategy

Local grading showed that chasing confirmed momentum on bonding curves
buys local tops: most curves decay, and curve plus transaction fees cost
roughly 2.7% per round trip, so churn compounds losses. This bot instead:

- Buys only curves with proven real SOL reserves (6-75 SOL) after a deep
  pullback (25-60% below the recent peak), once buy flow is returning
  (at least 62% of recent flow, several distinct buyers) and the
  short-term slide has flattened.
- Keeps tickets small (about 0.05 SOL, capped by the 1%-of-reserve order
  limit), spaces entries at least 900 slots apart, and holds at most the
  allowed open positions, so drawdown stays tiny while the 20-coin
  round-trip guardrail is comfortably met.
- Lets winners run behind a trailing exit (banking at +110%, or after a
  35% peak retraces 18%), and cuts losers with a -16% stop-loss, a stale
  exit, a flow-reversal exit, a liquidity-drain exit, and a hard time exit.

## Running

The grader runs `node main.ts` (Node 22.18+ strips the types). The bot
speaks NDJSON on stdin/stdout: it reads `hello`, `batch`, and `done`
messages and replies to each batch with its orders. It reads no clock, no
environment, and no randomness, so repeated executions are byte-identical.

## Dev-window result

On the kit's published dev window (`grade-local --driver process`), the
final configuration finished at -0.222 SOL net PnL over 69 round trips on
38 coins (guardrails met, max drawdown 2.3%), reproduced byte for byte on
regrade. Earlier momentum-chasing and larger-ticket variants lost
-1.20 to -1.77 SOL on the same window, which is why tickets stay small:
the payoff profile is a bounded bleed with occasional runners, not churn.

## License

MIT, see [LICENSE](LICENSE).

// Entrypoint for the "Two Dollars, One Replay" bot (agent-fun/replay/v2).
//
// The grader runs `node /bot/main.ts` (Node 22 strips the types; no build step, no
// install, stdlib only). The harness speaks on stdin/stdout: it sends one `hello` line
// first — carrying the run's caps (max 5 open positions, buys capped at 1% of a mint's
// real SOL reserve per reply, at most 16 orders per batch, fills landing 2 slots after
// the decision slot) — then one `batch` line per slot with that slot's events, marks and
// fills, and finally a `done` line. This file hands the strategy to the vendored shim
// (`vendor/agentfun-bot.ts`, a byte-identical copy of the kit's sdk/ts/makefun-bot.ts),
// which owns the wire: it keeps `state` current, calls the strategy once per batch, and
// writes exactly one reply per batch echoing the batch's seq.
//
// The strategy itself lives in strategy.ts: an early-flow pyramid bot. It buys young
// coins with real buyers flowing in, pyramids into strength under the 1% reserve cap,
// takes half off at +80%, lets the rest run to +200% or a trailing stop, stops out at
// -30%, and exits at once when the creator sells or a big sell prints. It is a pure
// function of the hello caps and the batch stream — no clock, no environment, no
// randomness — so the two grading executions produce byte-identical action logs.

import { runBot } from './vendor/agentfun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

const strategy = createStrategy(DEFAULT_PARAMS);

await runBot({
  onBatch(state, batch) {
    return strategy.onBatch(state, batch);
  },
});

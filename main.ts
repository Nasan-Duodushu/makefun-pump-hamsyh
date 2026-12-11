// Entry point: hand the second-wave confirmation scalper to the vendored
// replay shim, which owns the wire protocol and the account bookkeeping.
import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));

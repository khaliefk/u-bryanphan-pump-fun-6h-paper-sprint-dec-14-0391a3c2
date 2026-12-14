// Thin entrypoint for the pump.fun paper sprint bot.
// The vendored shim owns the hello/batch/orders wire protocol:
// it reads each batch, asks the bot for orders for that slot, and
// writes the reply. strategy.ts holds every trading decision.
import { runBot } from './vendor/makefun-bot.ts';
import { buildBot } from './strategy.ts';

await runBot(buildBot());

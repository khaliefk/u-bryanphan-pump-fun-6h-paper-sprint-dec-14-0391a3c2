// Entrypoint: run the strategy over the vendored replay shim.
import { runBot } from './vendor/makefun-bot.ts';
import { buildBot } from './strategy.ts';

await runBot(buildBot());

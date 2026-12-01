import { app } from './app';
import { receiveMail } from './mail';
import { runReadQueue } from './routes/ocr';
import { runWaQueue } from './waRead';
import { runProofQueue } from './proof';
import { runChecks } from './waChecks';
import { runMorningSync } from './bankMorning';
import type { Env } from './types';

// /api/* is handled here (see run_worker_first in wrangler.jsonc); everything else is a static asset.
// Mail to Bookr's address (Cloudflare Email Routing, "Send to a Worker") arrives in email().
export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    return app.fetch(request, env, ctx);
  },
  email(message: ForwardableEmailMessage, env: Env) {
    return receiveMail(message, env);
  },
  // Every minute (triggers.crons in wrangler.jsonc): read the pages still waiting in the reading queue,
  // and the WhatsApp files waiting to be read.
  scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(runReadQueue(env));
    ctx.waitUntil(runWaQueue(env).catch((e) => console.error('wa queue', e)));
    // WhatsApp payment checks (29 Nov 2026): tick and ask in groups switched on.
    ctx.waitUntil(runChecks(env).catch((e) => console.error('wa checks', e)));
    // Payment proof screenshots (30 Nov 2026) waiting to be read.
    ctx.waitUntil(runProofQueue(env).catch((e) => console.error('proof queue', e)));
    // The bank statement sheets and card reports, by themselves at 9 am and 12 noon India time (2 Dec 2026).
    ctx.waitUntil(runMorningSync(env).catch((e) => console.error('morning bank sync', e)));
  },
};

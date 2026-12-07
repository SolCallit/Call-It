import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Request timing. Wrap a route handler with timed('name', handler) and call mark('step') after each
 * slow step (auth, db, rpc…). Each request logs one line to Vercel runtime logs:
 *   [timing] wallet/balances 200 412ms · auth=8ms rpc=398ms rest=6ms
 * and sends a Server-Timing header, so the same split shows in the browser's Network tab.
 * mark() is a no-op outside a timed() request, so shared helpers can call it safely.
 */
type Run = { t0: number; marks: [string, number][] };
const als = new AsyncLocalStorage<Run>();

export function mark(step: string) {
  const r = als.getStore();
  if (r) r.marks.push([step, performance.now()]);
}

export function timed<A extends unknown[]>(route: string, handler: (req: Request, ...args: A) => Promise<Response>) {
  return async (req: Request, ...args: A): Promise<Response> => {
    const run: Run = { t0: performance.now(), marks: [] };
    let res: Response | undefined;
    try {
      res = await als.run(run, () => handler(req, ...args));
      return res;
    } finally {
      const end = performance.now();
      let prev = run.t0;
      const parts: [string, number][] = run.marks.map(([n, at]) => { const d = at - prev; prev = at; return [n, d]; });
      if (parts.length) parts.push(['rest', end - prev]);
      const total = Math.round(end - run.t0);
      const split = parts.map(([n, d]) => `${n}=${Math.round(d)}ms`).join(' ');
      console.log(`[timing] ${route} ${res?.status ?? 'threw'} ${total}ms${split ? ' · ' + split : ''}`);
      try {
        res?.headers.set('Server-Timing', [...parts.map(([n, d]) => `${n};dur=${Math.round(d)}`), `total;dur=${total}`].join(', '));
      } catch { /* immutable headers: log line is enough */ }
    }
  };
}

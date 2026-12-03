import type { IncomingMessage, ServerResponse } from 'http';
import { createServerApp } from '../server.ts';

let appPromise: ReturnType<typeof createServerApp> | null = null;

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  if (!appPromise) {
    appPromise = createServerApp();
  }
  const app = await appPromise;
  app(req as Parameters<typeof app>[0], res as Parameters<typeof app>[1]);
}

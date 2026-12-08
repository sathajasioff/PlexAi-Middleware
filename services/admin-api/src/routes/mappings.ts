import type { FastifyInstance } from 'fastify';
import { GHL_MAPPINGS } from '@plexai-mw/contracts';
import type { RouteDeps } from '../server.js';

/** GET /api/mappings: read-only list of the GHL tags / stages / custom fields the middleware writes. */
export async function mappingRoutes(app: FastifyInstance, _deps: RouteDeps) {
  app.get('/mappings', async () => ({ mappings: GHL_MAPPINGS }));
}

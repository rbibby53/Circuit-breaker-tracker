import { atLeast, effectiveRole, type PhotoImportResult } from '@cbt/core';
import type { FastifyInstance } from 'fastify';
import { actorOf, requireAuth } from '../context';
import type { DB } from '../db';
import { badRequest, forbidden } from '../errors';
import { MAX_PHOTO_BYTES, type PhotoImport } from '../photoImport';
import { AccessData } from '../repo';

/** Import from a photo (optional): a picture of a circuit directory becomes rows for the Import page. */
export function photoImportRoutes(app: FastifyInstance, db: DB, photos: PhotoImport): void {
  /** Importing needs Editor somewhere; the same people may have a directory read. */
  const requireEditor = (req: Parameters<typeof requireAuth>[0]) => {
    const actor = actorOf(requireAuth(req));
    const access = new AccessData(db);
    const ok =
      actor.isAdmin ||
      [...access.nodes.values()].some((n) => atLeast(effectiveRole(actor, n, access.grants), 'editor'));
    if (!ok) throw forbidden('You need Editor access somewhere to import circuits.');
  };

  app.post(
    '/api/import/photo',
    {
      bodyLimit: MAX_PHOTO_BYTES,
      // Before the body is read, so only someone who may import can make the server take in a picture.
      onRequest: async (req) => requireEditor(req),
      config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    },
    async (req): Promise<PhotoImportResult> => {
      requireEditor(req);
      if (!Buffer.isBuffer(req.body) || req.body.length === 0) throw badRequest('Choose a picture of the directory.');
      return photos.read(req.body);
    },
  );
}

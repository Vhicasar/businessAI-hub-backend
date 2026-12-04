import { PrismaClient } from '@prisma/client';
import { requestContext } from '../../shared/context';
import { logger } from '../../shared/logger';
import { TENANT_MODELS } from './tenant-models.generated';

/**
 * Models that carry an `organizationId` column get automatic tenant scoping:
 * - reads/updates/deletes: `where.organizationId` is injected
 * - creates: `data.organizationId` is injected when absent
 *
 * TENANT_MODELS is generated from the schema by scripts/generate-tenant-models.js
 * (runs with `npm run prisma:generate`), since Prisma 5 removed runtime DMMF access.
 */

// Ops whose `where` accepts arbitrary filters — safe to AND-inject the tenant.
const READ_OPS = new Set(['findFirst', 'findFirstOrThrow', 'findMany', 'count', 'aggregate', 'groupBy']);
const WRITE_WHERE_OPS = new Set(['updateMany', 'deleteMany']);
const CREATE_OPS = new Set(['create', 'createMany']);
/*
 * Ops keyed by a unique input.
 *
 * These used to run first and have their RESULT inspected, because older
 * Prisma rejected extra filters beside a unique key. That made the guarantee
 * worthless for writes: a cross-tenant `update` changed the row and a
 * `delete` removed it, and only then was an error thrown — the damage was
 * already committed and the error was false assurance.
 *
 * Prisma 5's extended where-unique allows ordinary scalar filters alongside
 * the unique key, so the tenant is now ANDed into `where` and the DATABASE
 * refuses the write atomically. No row matches, nothing is mutated, and
 * Prisma raises P2025, which the error handler already answers as 404 — the
 * honest response for a record you do not own, and one that does not confirm
 * the row exists under someone else the way the old error did.
 */
const UNIQUE_OPS = new Set(['findUnique', 'findUniqueOrThrow', 'update', 'delete', 'upsert']);

function currentOrgId(): string | undefined {
  const ctx = requestContext.get();
  if (!ctx || ctx.bypassTenant) return undefined;
  return ctx.organizationId;
}

const base = new PrismaClient({
  log: [
    { emit: 'event', level: 'warn' },
    { emit: 'event', level: 'error' },
  ],
});

base.$on('warn', (e) => logger.warn({ prisma: e.message }));
base.$on('error', (e) => logger.error({ prisma: e.message }));

export const prisma = base.$extends({
  name: 'tenantScope',
  query: {
    $allModels: {
      /**
       * Parameters are annotated rather than inferred.
       *
       * Letting TypeScript infer them makes it build a union over every model
       * × every operation, which crossed its complexity limit (TS2590) as the
       * schema grew — failing the build for reasons unrelated to whatever
       * change happened to add the next model. The runtime contract is exactly
       * this: a model name, an operation name, the args, and a continuation.
       */
      async $allOperations({
        model,
        operation,
        args,
        query,
      }: {
        model?: string;
        operation: string;
        args: unknown;
        query: (args: unknown) => Promise<unknown>;
      }) {
        if (!model || !TENANT_MODELS.has(model)) return query(args);
        const orgId = currentOrgId();
        if (!orgId) return query(args);

        const a = args as Record<string, unknown>;

        if (READ_OPS.has(operation) || WRITE_WHERE_OPS.has(operation)) {
          a.where = { AND: [{ organizationId: orgId }, (a.where as object) ?? {}] };
        } else if (CREATE_OPS.has(operation)) {
          if (operation === 'create') {
            const data = (a.data ?? {}) as Record<string, unknown>;
            if (data.organizationId === undefined && data.organization === undefined) {
              data.organizationId = orgId;
            }
            a.data = data;
          } else {
            const data = a.data;
            if (Array.isArray(data)) {
              a.data = data.map((d: Record<string, unknown>) =>
                d.organizationId === undefined ? { ...d, organizationId: orgId } : d
              );
            }
          }
        } else if (UNIQUE_OPS.has(operation)) {
          // The tenant becomes part of the match, so a row owned by someone
          // else simply is not found — for reads and writes alike.
          a.where = { ...((a.where as Record<string, unknown>) ?? {}), organizationId: orgId };

          // An upsert that finds nothing goes on to create, so the new row has
          // to be stamped too or it would be created unowned.
          if (operation === 'upsert') {
            const create = (a.create ?? {}) as Record<string, unknown>;
            if (create.organizationId === undefined && create.organization === undefined) {
              create.organizationId = orgId;
            }
            a.create = create;
          }
          return query(args);
        }
        return query(args);
      },
    },
  },
});

export type Db = typeof prisma;

/** Raw client for system jobs, platform admin and migrations. Use sparingly. */
export const prismaUnscoped = base;

export async function connectDatabase(): Promise<void> {
  await base.$connect();
  logger.info('Database connected');
}

export async function disconnectDatabase(): Promise<void> {
  await base.$disconnect();
}

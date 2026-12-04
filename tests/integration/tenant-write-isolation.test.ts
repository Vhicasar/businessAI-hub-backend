import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { prisma, prismaUnscoped, disconnectDatabase } from '../../src/infrastructure/database/prisma';
import { HAS_TEST_DB, asTenant, createOrgFixture, resetDb } from './helpers';

/**
 * Unique-keyed writes must be REFUSED, not reported.
 *
 * The extension used to run the mutation and inspect its result, so a
 * cross-tenant `update` changed the row and a `delete` removed it before the
 * error was raised. These tests assert the state of the data afterwards, not
 * just that something threw — the throw was never the part that was missing.
 */
describe.skipIf(!HAS_TEST_DB)('tenant isolation on unique-keyed writes', () => {
  let mine: string;
  let theirs: string;
  let myRow: string;
  let theirRow: string;

  beforeEach(async () => {
    await resetDb();
    mine = (await createOrgFixture('Mine')).org.id;
    theirs = (await createOrgFixture('Theirs')).org.id;
    myRow = (await prismaUnscoped.customer.create({
      data: { organizationId: mine, firstName: 'Ada', email: 'ada@mine.test' },
    })).id;
    theirRow = (await prismaUnscoped.customer.create({
      data: { organizationId: theirs, firstName: 'Bola', email: 'bola@theirs.test' },
    })).id;
  });

  afterAll(async () => {
    await disconnectDatabase();
  });

  it('a cross-tenant update does not change the row', async () => {
    await expect(
      asTenant(mine, () => prisma.customer.update({ where: { id: theirRow }, data: { firstName: 'Hacked' } })),
    ).rejects.toMatchObject({ code: 'P2025' });

    const row = await prismaUnscoped.customer.findUnique({ where: { id: theirRow } });
    expect(row?.firstName).toBe('Bola');
  });

  it('a cross-tenant delete does not remove the row', async () => {
    await expect(
      asTenant(mine, () => prisma.customer.delete({ where: { id: theirRow } })),
    ).rejects.toMatchObject({ code: 'P2025' });

    const row = await prismaUnscoped.customer.findUnique({ where: { id: theirRow } });
    expect(row).not.toBeNull();
    expect(row?.firstName).toBe('Bola');
  });

  it('a cross-tenant upsert neither updates nor steals the row', async () => {
    // No row matches (wrong tenant), so upsert attempts a create with that id,
    // which the primary key refuses. Either way their row is left alone.
    await asTenant(mine, () =>
      prisma.customer.upsert({
        where: { id: theirRow },
        create: { firstName: 'Injected', email: 'x@mine.test' },
        update: { firstName: 'Hacked' },
      }),
    ).catch(() => undefined);

    const row = await prismaUnscoped.customer.findUnique({ where: { id: theirRow } });
    expect(row?.firstName).toBe('Bola');
    expect(row?.organizationId).toBe(theirs);
  });

  it('a cross-tenant read is not found', async () => {
    expect(await asTenant(mine, () => prisma.customer.findUnique({ where: { id: theirRow } }))).toBeNull();
    await expect(
      asTenant(mine, () => prisma.customer.findUniqueOrThrow({ where: { id: theirRow } })),
    ).rejects.toMatchObject({ code: 'P2025' });
  });

  // ── The other half: own-tenant work must be untouched by all of this ────
  it('still updates my own row', async () => {
    const updated = await asTenant(mine, () =>
      prisma.customer.update({ where: { id: myRow }, data: { firstName: 'Ada-Updated' } }),
    );
    expect(updated.firstName).toBe('Ada-Updated');
  });

  it('still deletes my own row', async () => {
    await asTenant(mine, () => prisma.customer.delete({ where: { id: myRow } }));
    expect(await prismaUnscoped.customer.findUnique({ where: { id: myRow } })).toBeNull();
  });

  it('still upserts my own row through the update path', async () => {
    const out = await asTenant(mine, () =>
      prisma.customer.upsert({
        where: { id: myRow },
        create: { firstName: 'Nope', email: 'nope@mine.test' },
        update: { firstName: 'Ada-Upserted' },
      }),
    );
    expect(out.firstName).toBe('Ada-Upserted');
  });

  it('upserts a new row into my own tenant, stamped correctly', async () => {
    // Customer's uniques are id, organizationId_email and organizationId_phone
    // — the compound is what real code keys an upsert on.
    const out = await asTenant(mine, () =>
      prisma.customer.upsert({
        where: { organizationId_email: { organizationId: mine, email: 'fresh@mine.test' } },
        create: { firstName: 'Fresh', email: 'fresh@mine.test' },
        update: { firstName: 'Existing' },
      }),
    );
    expect(out.firstName).toBe('Fresh');
    expect(out.organizationId).toBe(mine);
  });

  it('a compound-unique upsert aimed at another tenant cannot reach it', async () => {
    await asTenant(mine, () =>
      prisma.customer.upsert({
        where: { organizationId_email: { organizationId: theirs, email: 'bola@theirs.test' } },
        create: { firstName: 'Injected', email: 'bola@theirs.test' },
        update: { firstName: 'Hacked' },
      }),
    ).catch(() => undefined);

    const row = await prismaUnscoped.customer.findUnique({ where: { id: theirRow } });
    expect(row?.firstName).toBe('Bola');
  });

  it('still reads my own row by unique key', async () => {
    const row = await asTenant(mine, () => prisma.customer.findUnique({ where: { id: myRow } }));
    expect(row?.firstName).toBe('Ada');
  });
});

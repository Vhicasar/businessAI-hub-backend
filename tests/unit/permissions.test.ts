import { describe, expect, it } from 'vitest';
import {
  ALL_PERMISSION_KEYS,
  ALL_PERMISSIONS,
  OWNER_ROLE_NAME,
  SYSTEM_ROLE_TEMPLATES,
} from '../../src/shared/permissions';

describe('permission catalog', () => {
  it('has unique, well-formed keys', () => {
    expect(new Set(ALL_PERMISSION_KEYS).size).toBe(ALL_PERMISSION_KEYS.length);
    for (const key of ALL_PERMISSION_KEYS) {
      expect(key).toMatch(/^[a-z_]+\.[a-z_]+$/);
    }
    expect(ALL_PERMISSIONS.length).toBeGreaterThan(100);
  });

  it('every role template references only existing permission keys', () => {
    const valid = new Set(ALL_PERMISSION_KEYS);
    for (const [role, tpl] of Object.entries(SYSTEM_ROLE_TEMPLATES)) {
      const unknown = tpl.permissions.filter((k) => !valid.has(k));
      expect(unknown, `role "${role}" has unknown keys: ${unknown.join(', ')}`).toEqual([]);
      expect(new Set(tpl.permissions).size, `role "${role}" has duplicates`).toBe(
        tpl.permissions.length
      );
    }
  });

  it('Owner has every permission; others are strict subsets', () => {
    const owner = SYSTEM_ROLE_TEMPLATES[OWNER_ROLE_NAME]!;
    expect(new Set(owner.permissions)).toEqual(new Set(ALL_PERMISSION_KEYS));
    for (const [name, tpl] of Object.entries(SYSTEM_ROLE_TEMPLATES)) {
      if (name === OWNER_ROLE_NAME) continue;
      expect(tpl.permissions.length).toBeLessThan(owner.permissions.length);
    }
  });

  /*
   * The manufacturing lifecycle keys.
   *
   * Worth asserting rather than trusting, because a mistyped key fails
   * SILENTLY in the worst direction: `requirePermission('production.delte')`
   * denies everybody, including the owner's own Manufacturing Admin, and the
   * only symptom is a button that does nothing. The route guards and the
   * catalogue have to agree, and this is where that is checked.
   */
  it('archive and delete are separately grantable for recipes and runs', () => {
    for (const key of [
      'bom.archive', 'bom.delete', 'production.archive', 'production.delete',
    ]) {
      expect(ALL_PERMISSION_KEYS, `missing ${key}`).toContain(key);
    }

    // Whoever runs manufacturing gets all four, or the feature is unreachable
    // for the role it was built for.
    const admin = SYSTEM_ROLE_TEMPLATES['Manufacturing Admin']!;
    for (const key of [
      'bom.archive', 'bom.delete', 'production.archive', 'production.delete',
    ]) {
      expect(admin.permissions, `Manufacturing Admin missing ${key}`).toContain(key);
    }

    /*
     * A production manager runs production; removing records is not theirs by
     * default. They can still cancel a run and archive it, which covers every
     * operational need — deleting also returns materials to store and takes
     * the order off the books, so it is granted deliberately.
     */
    const manager = SYSTEM_ROLE_TEMPLATES['Production Manager']!;
    expect(manager.permissions).toContain('production.archive');
    expect(manager.permissions).toContain('bom.archive');
    expect(manager.permissions).toContain('production.cancel');
    expect(manager.permissions).not.toContain('production.delete');
    expect(manager.permissions).not.toContain('bom.delete');
  });

  /*
   * The solo operator.
   *
   * A one-person business is the organisation's owner, and the owner must hold
   * every new permission the moment it ships — otherwise adding a key locks
   * somebody out of their own data. Two independent mechanisms guarantee it:
   * the Owner template is literally ALL_PERMISSION_KEYS (asserted above), and
   * `isOwnerMembership` bypasses the check regardless. This pins the first.
   */
  it('a solo owner holds every manufacturing lifecycle permission', () => {
    const owner = SYSTEM_ROLE_TEMPLATES[OWNER_ROLE_NAME]!;
    for (const key of [
      'bom.archive', 'bom.delete', 'bom.update', 'bom.activate',
      'production.archive', 'production.delete', 'production.cancel',
    ]) {
      expect(owner.permissions, `owner missing ${key}`).toContain(key);
    }
  });

  it('guard rails: only Owner and Manager can manage billing or security', () => {
    for (const [name, tpl] of Object.entries(SYSTEM_ROLE_TEMPLATES)) {
      if (name === 'Owner') continue;
      expect(tpl.permissions).not.toContain('billing.manage');
      if (name !== 'Manager') {
        expect(tpl.permissions).not.toContain('settings.manage_users');
      }
    }
  });
});

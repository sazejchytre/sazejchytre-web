import type { CollectionConfig } from 'payload'

import { canAccessAdminPanel, isAdmin } from '@/lib/access'
import {
  bindOnLogin,
  guardAdministratorChanges,
  lockOnLogout,
  refuseLastAdministratorRemoval,
  removeBindingAfterDelete,
  reverifyNewPassword,
} from '@/lib/admin-presence/hooks'
import {
  ADMIN_LOCK_TIME_MS,
  ADMIN_MAX_LOGIN_ATTEMPTS,
} from '@/lib/admin-presence/policy'

/**
 * Admin users. This is the only auth-enabled collection, and every user in
 * it is a full administrator.
 *
 * Every access rule is written out explicitly — Payload's defaults grant public
 * read to non-auth collections, and inheriting a default is how a collection
 * ends up world-readable by accident.
 *
 * ADMINISTRATOR RULES (`src/lib/admin-presence/`)
 *
 * - Outside explicit development (`NODE_ENV=development`), an account is
 *   created only by a signed-in administrator, or by the private command
 *   (`src/scripts/admin-access.ts`, `docs/DEPLOYMENT.md`) while no usable
 *   administrator exists. The rule lives in `beforeOperation`, which runs on
 *   every create regardless of access overrides.
 * - Every new password meets the administrator password policy and is
 *   verified with Payload's own sign-in in the same transaction. A sign-in
 *   binds the stored credential only after checking it independently. Only
 *   bound, unchanged credentials with a valid lockout state make an account
 *   "usable".
 * - Rows are locked before Payload's read-modify-write operations, so a
 *   concurrent password change is never written back over.
 * - The last usable administrator cannot be removed through Payload.
 *   Removal by any other route is caught by the running server's presence
 *   check, which stops the server (`src/lib/admin-presence/runtime.ts`).
 */
export const Users: CollectionConfig = {
  slug: 'users',
  auth: {
    // Brute-force protection: 5 failures locks the account for 10 minutes.
    // Shared with the presence check, which treats a longer lock as invalid.
    maxLoginAttempts: ADMIN_MAX_LOGIN_ATTEMPTS,
    lockTime: ADMIN_LOCK_TIME_MS,
    tokenExpiration: 2 * 60 * 60, // seconds
    depth: 0,
    useAPIKey: false,
  },
  admin: {
    useAsTitle: 'email',
    defaultColumns: ['email', 'name', 'updatedAt'],
    // Only signed-in users of this collection may open /admin at all.
    hidden: false,
  },
  access: {
    // Every user is created by an administrator. The private command is the
    // one exception, enforced in `beforeOperation` below.
    create: isAdmin,
    read: isAdmin,
    update: isAdmin,
    delete: isAdmin,
    admin: canAccessAdminPanel,
    unlock: isAdmin,
  },
  hooks: {
    beforeOperation: [guardAdministratorChanges],
    afterChange: [reverifyNewPassword],
    beforeLogin: [bindOnLogin],
    afterLogout: [lockOnLogout],
    beforeDelete: [refuseLastAdministratorRemoval],
    afterDelete: [removeBindingAfterDelete],
  },
  fields: [
    {
      name: 'name',
      type: 'text',
      required: true,
      admin: { description: 'Display name shown in the admin panel.' },
    },
  ],
  timestamps: true,
}

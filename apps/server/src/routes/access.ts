import {
  ROLE_LABELS,
  canGrant,
  canManageGrant,
  canResetUser,
  canSeeUser,
  canView,
  grantCeiling,
  grantInputSchema,
  inviteInputSchema,
  isWithin,
  managerScopes,
  pathIds,
  resetLinkSchema,
  updateGrantSchema,
  updateUserSchema,
  type AccessResponse,
  type ActivityItem,
  type Actor,
  type CreatedLink,
  type PendingInvite,
  type Role,
  type UserListItem,
} from '@cbt/core';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { audit } from '../audit';
import type { Config } from '../config';
import { actorOf, requireAdmin, requireAuth, requireRealAdmin } from '../context';
import { now, type DB } from '../db';
import { assertCheck, badRequest, conflict, forbidden, idParam, notFound, parse } from '../errors';
import {
  AccessData,
  getUser,
  otherNamesOf,
  ssoGroupsOf,
  toActor,
  toSummary,
  type GrantRow,
  type UserRow,
} from '../repo';
import { emailStatus, inviteMessage, resetMessage, sendMail } from '../mail';
import { destroyUserSessions } from '../sessions';
import { daysFromNow, hoursFromNow, newToken } from '../tokens';
import { adminCount } from '../users';

/** Email a link that has just been made. A failure is reported, not thrown: the link still works. */
async function emailLink(link: CreatedLink, send: () => Promise<void>, to: string): Promise<CreatedLink> {
  try {
    await send();
    return { ...link, emailedTo: to };
  } catch (err) {
    return { ...link, emailError: err instanceof Error ? err.message : 'Sending failed.' };
  }
}

/** Refuse before making a link that was asked to go by email when email cannot be sent. */
function assertEmail(config: Config): void {
  const status = emailStatus(config);
  if (!status.enabled) {
    throw badRequest(
      status.problem
        ? `Email is not working yet: ${status.problem}`
        : 'Email is not set up here. Copy the link instead, or ask an admin to set up email under Settings.',
    );
  }
}

function baseUrl(config: Config, req: FastifyRequest): string {
  return config.appUrl ?? `${req.protocol}://${req.host}${config.basePath}`;
}

/**
 * Unused, unexpired invites the actor manages: at one location, or everywhere. Uses the same
 * rules as revoking, so `canRevoke` matches what DELETE /api/invites/:id allows.
 */
function pendingInvites(db: DB, actor: Actor, access: AccessData, locationId?: number): PendingInvite[] {
  const rows = db
    .prepare(
      `SELECT i.id, i.location_id, i.role, i.invite_limit, i.note, i.created_at, i.expires_at,
              u.display_name AS created_by_name
       FROM invites i LEFT JOIN users u ON u.id = i.created_by
       WHERE i.used_at IS NULL AND i.expires_at > ? ${locationId === undefined ? '' : 'AND i.location_id = ?'}
       ORDER BY i.created_at DESC, i.id DESC`,
    )
    .all(...(locationId === undefined ? [now()] : [now(), locationId])) as {
    id: number;
    location_id: number;
    role: Role;
    invite_limit: Role | null;
    note: string | null;
    created_at: string;
    expires_at: string;
    created_by_name: string | null;
  }[];
  const out: PendingInvite[] = [];
  for (const r of rows) {
    const node = access.node(r.location_id);
    if (!node || !canView(actor, node, access.grants) || !grantCeiling(actor, node, access.grants)) continue;
    out.push({
      id: r.id,
      locationId: r.location_id,
      locationPath: access.pathLabel(r.location_id),
      role: r.role,
      inviteLimit: r.invite_limit,
      note: r.note,
      createdAt: r.created_at,
      expiresAt: r.expires_at,
      createdBy: r.created_by_name,
      canRevoke: canManageGrant(
        actor,
        node,
        { userId: -1, locationId: r.location_id, role: r.role, inviteLimit: r.invite_limit },
        access.grants,
      ).ok,
    });
  }
  return out;
}

export function accessRoutes(app: FastifyInstance, db: DB, config: Config): void {
  const usersById = () => new Map((db.prepare('SELECT * FROM users').all() as UserRow[]).map((u) => [u.id, u]));

  // ---- Who can see a location -------------------------------------------------------

  app.get('/api/locations/:id/access', async (req): Promise<AccessResponse> => {
    const auth = requireAuth(req);
    const actor = actorOf(auth);
    const id = idParam((req.params as { id: string }).id);
    const access = new AccessData(db);
    const node = access.node(id);
    if (!node || !canView(actor, node, access.grants)) throw notFound();
    const ceiling = grantCeiling(actor, node, access.grants);
    if (!ceiling) throw forbidden('Only managers can see who has access here.');

    const users = usersById();
    const chain = new Set(pathIds(node.path));
    const dto = (g: GrantRow) => {
      const gNode = access.node(g.location_id)!;
      return access.grantDto(
        g,
        users.get(g.user_id)!,
        canManageGrant(
          actor,
          gNode,
          {
            userId: g.user_id,
            locationId: g.location_id,
            role: g.role,
            inviteLimit: g.invite_limit,
          },
          access.grants,
        ).ok,
      );
    };
    const l = access.byId.get(id)!;
    const groupDto = (g: (typeof access.groupGrants)[number]) => access.groupGrantDto(g, users.get(g.userId)!);
    return {
      location: { id, name: l.name, kind: l.kind, path: access.pathLabel(id) },
      applies: [
        ...access.grantRows
          .filter((g) => chain.has(g.location_id))
          .map((g) => ({ ...dto(g), inherited: g.location_id !== id })),
        ...access.groupGrants
          .filter((g) => chain.has(g.locationId))
          .map((g) => ({ ...groupDto(g), inherited: g.locationId !== id })),
      ],
      inside: [
        ...access.grantRows.filter((g) => g.location_id !== id && isWithin(access.node(g.location_id)!, id)).map(dto),
        ...access.groupGrants
          .filter((g) => g.locationId !== id && isWithin(access.node(g.locationId)!, id))
          .map(groupDto),
      ],
      ceiling,
      admins: [...users.values()].filter((u) => u.is_admin && !u.disabled).map(toSummary),
    };
  });

  // ---- Grants -----------------------------------------------------------------------

  app.post('/api/locations/:id/grants', async (req) => {
    const auth = requireAuth(req);
    const actor = actorOf(auth);
    const id = idParam((req.params as { id: string }).id);
    const body = parse(grantInputSchema, req.body);
    const access = new AccessData(db);
    const node = access.node(id);
    if (!node || !canView(actor, node, access.grants)) throw notFound();
    const target = getUser(db, body.userId);
    // Managers may only pick people they can already see; everyone else is invited by link.
    if (
      !target ||
      target.disabled ||
      !canSeeUser(
        actor,
        access.grants.filter((g) => g.userId === target.id),
        access.nodes,
        access.grants,
      )
    ) {
      throw notFound('User not found. Send them an invite link instead.');
    }
    assertCheck(canGrant(actor, node, body, access.grants));
    if (access.grantRows.some((g) => g.user_id === target.id && g.location_id === id)) {
      throw conflict(`${target.display_name} already has access here. Edit that grant instead.`);
    }
    const r = db
      .prepare(
        'INSERT INTO grants (user_id, location_id, role, invite_limit, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(target.id, id, body.role, body.inviteLimit, auth.user.id, now());
    audit(
      db,
      auth,
      {
        action: 'grant.create',
        entity: 'grant',
        entityId: Number(r.lastInsertRowid),
        locationId: id,
        summary: `Gave ${target.display_name} ${ROLE_LABELS[body.role]} access`,
        after: body,
      },
      access,
    );
    return { id: Number(r.lastInsertRowid) };
  });

  const loadGrant = (actor: ReturnType<typeof actorOf>, access: AccessData, id: number) => {
    const g = access.grantRows.find((x) => x.id === id);
    const node = g ? access.node(g.location_id) : undefined;
    if (!g || !node || !canView(actor, node, access.grants)) throw notFound();
    return { g, node };
  };

  app.patch('/api/grants/:id', async (req) => {
    const auth = requireAuth(req);
    const actor = actorOf(auth);
    const access = new AccessData(db);
    const { g, node } = loadGrant(actor, access, idParam((req.params as { id: string }).id));
    const body = parse(updateGrantSchema, req.body);
    const existing = { userId: g.user_id, locationId: g.location_id, role: g.role, inviteLimit: g.invite_limit };
    assertCheck(canManageGrant(actor, node, existing, access.grants));
    assertCheck(canGrant(actor, node, { userId: g.user_id, ...body }, access.grants));
    db.prepare('UPDATE grants SET role = ?, invite_limit = ? WHERE id = ?').run(body.role, body.inviteLimit, g.id);
    audit(
      db,
      auth,
      {
        action: 'grant.update',
        entity: 'grant',
        entityId: g.id,
        locationId: g.location_id,
        summary: `Changed ${getUser(db, g.user_id)?.display_name ?? 'someone'} to ${ROLE_LABELS[body.role]}`,
        before: { role: g.role, inviteLimit: g.invite_limit },
        after: body,
      },
      access,
    );
    return { ok: true };
  });

  app.delete('/api/grants/:id', async (req) => {
    const auth = requireAuth(req);
    const actor = actorOf(auth);
    const access = new AccessData(db);
    const { g, node } = loadGrant(actor, access, idParam((req.params as { id: string }).id));
    assertCheck(
      canManageGrant(
        actor,
        node,
        { userId: g.user_id, locationId: g.location_id, role: g.role, inviteLimit: g.invite_limit },
        access.grants,
      ),
    );
    db.prepare('DELETE FROM grants WHERE id = ?').run(g.id);
    audit(
      db,
      auth,
      {
        action: 'grant.delete',
        entity: 'grant',
        entityId: g.id,
        locationId: g.location_id,
        summary: `Removed ${getUser(db, g.user_id)?.display_name ?? 'someone'}'s ${ROLE_LABELS[g.role]} access`,
        before: { userId: g.user_id, role: g.role, inviteLimit: g.invite_limit },
      },
      access,
    );
    return { ok: true };
  });

  // ---- Invites ----------------------------------------------------------------------

  app.post('/api/locations/:id/invites', async (req): Promise<CreatedLink> => {
    const auth = requireAuth(req);
    const actor = actorOf(auth);
    const id = idParam((req.params as { id: string }).id);
    const body = parse(inviteInputSchema, req.body);
    const access = new AccessData(db);
    const node = access.node(id);
    if (!node || !canView(actor, node, access.grants)) throw notFound();
    assertCheck(canGrant(actor, node, { userId: -1, role: body.role, inviteLimit: body.inviteLimit }, access.grants));
    if (body.email) assertEmail(config);
    // An emailed invite is listed under the address it went to, unless it has a note.
    const note = body.note || body.email || null;
    const { token, hash } = newToken();
    const expiresAt = daysFromNow(config.settings.get('inviteDays'));
    const r = db
      .prepare(
        'INSERT INTO invites (token_hash, location_id, role, invite_limit, note, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(hash, id, body.role, body.inviteLimit, note, auth.user.id, now(), expiresAt);
    audit(
      db,
      auth,
      {
        action: 'invite.create',
        entity: 'invite',
        entityId: Number(r.lastInsertRowid),
        locationId: id,
        summary: `${body.email ? 'Emailed' : 'Created'} ${/^[aeiou]/i.test(ROLE_LABELS[body.role]) ? 'an' : 'a'} ${ROLE_LABELS[body.role]} invite${note ? ` for ${note}` : ''}`,
        after: body,
      },
      access,
    );
    const link: CreatedLink = { url: `${baseUrl(config, req)}/invite/${token}`, expiresAt };
    if (!body.email) return link;
    const to = body.email;
    return emailLink(
      link,
      () =>
        sendMail(
          config,
          inviteMessage(config, to, {
            ...link,
            invitedBy: auth.realUser.display_name,
            locationPath: access.pathLabel(id),
            roleLabel: ROLE_LABELS[body.role],
          }),
          'an invite',
        ),
      to,
    );
  });

  app.get('/api/locations/:id/invites', async (req): Promise<PendingInvite[]> => {
    const auth = requireAuth(req);
    const actor = actorOf(auth);
    const id = idParam((req.params as { id: string }).id);
    const access = new AccessData(db);
    const node = access.node(id);
    if (!node || !canView(actor, node, access.grants) || !grantCeiling(actor, node, access.grants)) throw notFound();
    return pendingInvites(db, actor, access, id);
  });

  /** Every unused invite in the locations the person manages, newest first. */
  app.get('/api/invites', async (req): Promise<PendingInvite[]> => {
    const auth = requireAuth(req);
    const actor = actorOf(auth);
    const access = new AccessData(db);
    if (!actor.isAdmin && managerScopes(actor, access.grants).length === 0) {
      throw forbidden('Only managers can see pending invites.');
    }
    return pendingInvites(db, actor, access);
  });

  app.delete('/api/invites/:id', async (req) => {
    const auth = requireAuth(req);
    const actor = actorOf(auth);
    const id = idParam((req.params as { id: string }).id);
    const inv = db.prepare('SELECT * FROM invites WHERE id = ? AND used_at IS NULL').get(id) as
      | {
          id: number;
          location_id: number;
          role: 'viewer' | 'editor' | 'manager';
          invite_limit: 'viewer' | 'editor' | 'manager' | null;
        }
      | undefined;
    const access = new AccessData(db);
    const node = inv ? access.node(inv.location_id) : undefined;
    if (!inv || !node || !canView(actor, node, access.grants)) throw notFound();
    assertCheck(
      canManageGrant(
        actor,
        node,
        { userId: -1, locationId: inv.location_id, role: inv.role, inviteLimit: inv.invite_limit },
        access.grants,
      ),
    );
    db.prepare('DELETE FROM invites WHERE id = ?').run(id);
    audit(
      db,
      auth,
      {
        action: 'invite.revoke',
        entity: 'invite',
        entityId: id,
        locationId: inv.location_id,
        summary: 'Revoked an invite',
      },
      access,
    );
    return { ok: true };
  });

  // ---- Users ------------------------------------------------------------------------

  app.get('/api/users', async (req): Promise<UserListItem[]> => {
    const auth = requireAuth(req);
    const actor = actorOf(auth);
    const access = new AccessData(db);
    if (!actor.isAdmin && managerScopes(actor, access.grants).length === 0)
      throw forbidden('Only managers can list people.');
    const users = [...usersById().values()];
    const identities = db.prepare('SELECT user_id, provider FROM user_identities').all() as {
      user_id: number;
      provider: string;
    }[];
    const out: UserListItem[] = [];
    for (const u of users) {
      const theirs = access.grantRows.filter((g) => g.user_id === u.id);
      const theirLike = access.grants.filter((g) => g.userId === u.id);
      if (!actor.isAdmin && !canSeeUser(actor, theirLike, access.nodes, access.grants)) continue;
      // Managers only see the grants inside their own scope.
      const inScope = (locationId: number) =>
        actor.isAdmin || !!grantCeiling(actor, access.node(locationId)!, access.grants);
      const shown = theirs.filter((g) => inScope(g.location_id));
      out.push({
        ...toSummary(u),
        disabled: !!u.disabled,
        lastSeenAt: u.last_seen_at,
        hasPassword: !!u.password_hash,
        totp: !!u.totp_enabled_at,
        identities: identities.filter((i) => i.user_id === u.id).map((i) => i.provider),
        grants: [
          ...shown.map((g) =>
            access.grantDto(
              g,
              u,
              canManageGrant(
                actor,
                access.node(g.location_id)!,
                { userId: g.user_id, locationId: g.location_id, role: g.role, inviteLimit: g.invite_limit },
                access.grants,
              ).ok,
            ),
          ),
          ...access.groupGrants
            .filter((g) => g.userId === u.id && inScope(g.locationId))
            .map((g) => access.groupGrantDto(g, u)),
        ],
        canReset: canResetUser(actor, toActor(u), theirLike, access.nodes, access.grants).ok,
        ssoGroups: ssoGroupsOf(u),
        ssoGroupsAt: u.sso_groups_at,
        adminFromGroups: !!u.is_admin && !!u.admin_from_sso,
      });
    }
    return out.sort((a, b) => a.displayName.localeCompare(b.displayName));
  });

  app.patch('/api/users/:id', async (req) => {
    const auth = requireAuth(req);
    const actor = actorOf(auth);
    const id = idParam((req.params as { id: string }).id);
    const body = parse(updateUserSchema, req.body);
    const user = getUser(db, id);
    if (!user) throw notFound();
    // Admin rights and disabling are for admins. A name or email (for their picture) can also
    // be set by managers who could send this person a reset link.
    if (body.isAdmin !== undefined || body.disabled !== undefined) requireAdmin(auth);
    else if (!actor.isAdmin) {
      const access = new AccessData(db);
      const theirs = access.grants.filter((g) => g.userId === id);
      if (!canSeeUser(actor, theirs, access.nodes, access.grants)) throw notFound();
      assertCheck(canResetUser(actor, toActor(user), theirs, access.nodes, access.grants));
    }
    if (id === auth.user.id && (body.isAdmin === false || body.disabled === true)) {
      throw badRequest('You cannot remove your own admin rights or disable yourself.');
    }
    if (user.is_admin && (body.isAdmin === false || body.disabled === true) && adminCount(db) <= 1) {
      throw badRequest('There must always be at least one active admin.');
    }
    if (body.email && db.prepare('SELECT 1 FROM users WHERE email = ? AND id != ?').get(body.email, id)) {
      throw conflict('That email is already used by another account.');
    }
    const next = {
      displayName: body.displayName ?? user.display_name,
      email: body.email === undefined ? user.email : body.email || null,
      isAdmin: body.isAdmin ?? !!user.is_admin,
      disabled: body.disabled ?? !!user.disabled,
    };
    db.prepare('UPDATE users SET display_name = ?, email = ?, is_admin = ?, disabled = ? WHERE id = ?').run(
      next.displayName,
      next.email,
      next.isAdmin ? 1 : 0,
      next.disabled ? 1 : 0,
      id,
    );
    // Admin rights set by hand are no longer managed by admin groups.
    if (body.isAdmin !== undefined) db.prepare('UPDATE users SET admin_from_sso = 0 WHERE id = ?').run(id);
    if (next.disabled) destroyUserSessions(db, id);
    audit(db, auth, {
      action: 'user.update',
      entity: 'user',
      entityId: id,
      summary: `Updated ${next.displayName}`,
      before: {
        displayName: user.display_name,
        email: user.email,
        isAdmin: !!user.is_admin,
        disabled: !!user.disabled,
      },
      after: next,
    });
    return { ok: true };
  });

  app.delete('/api/users/:id', async (req) => {
    const auth = requireAuth(req);
    requireAdmin(auth);
    const id = idParam((req.params as { id: string }).id);
    const user = getUser(db, id);
    if (!user) throw notFound();
    if (id === auth.user.id) throw badRequest('You cannot delete yourself.');
    if (user.is_admin && adminCount(db) <= 1) throw badRequest('There must always be at least one active admin.');
    db.prepare('DELETE FROM users WHERE id = ?').run(id);
    audit(db, auth, {
      action: 'user.delete',
      entity: 'user',
      entityId: id,
      summary: `Deleted ${user.display_name}`,
      before: toSummary(user),
    });
    return { ok: true };
  });

  app.delete('/api/users/:id/identities/:provider', async (req) => {
    const auth = requireAuth(req);
    const id = idParam((req.params as { id: string }).id);
    if (id !== auth.realUser.id || auth.readOnly) requireAdmin(auth);
    const user = getUser(db, id);
    if (!user) throw notFound();
    const identities = db.prepare('SELECT COUNT(*) AS n FROM user_identities WHERE user_id = ?').get(id) as {
      n: number;
    };
    if (!user.password_hash && identities.n <= 1)
      throw badRequest('Set a password first, or the account cannot sign in.');
    db.prepare('DELETE FROM user_identities WHERE user_id = ? AND provider = ?').run(
      id,
      (req.params as { provider: string }).provider,
    );
    // Without single sign-on their groups no longer apply: drop group access, and admin rights
    // that came from an admin group (unless they are the last admin).
    db.prepare('UPDATE users SET sso_groups = NULL, sso_groups_at = NULL WHERE id = ?').run(id);
    if (user.is_admin && user.admin_from_sso && adminCount(db) > 1) {
      db.prepare('UPDATE users SET is_admin = 0, admin_from_sso = 0 WHERE id = ?').run(id);
    }
    audit(db, auth, {
      action: 'user.unlink',
      entity: 'user',
      entityId: id,
      summary: `Unlinked single sign-on from ${user.display_name}`,
    });
    return { ok: true };
  });

  /** End every sign-in someone has, e.g. a lost phone. Same rule as sending them a reset link. */
  app.post('/api/users/:id/sign-out', async (req) => {
    const auth = requireAuth(req);
    const actor = actorOf(auth);
    const id = idParam((req.params as { id: string }).id);
    const access = new AccessData(db);
    const user = getUser(db, id);
    if (!user) throw notFound();
    const theirs = access.grants.filter((g) => g.userId === id);
    if (!actor.isAdmin && !canSeeUser(actor, theirs, access.nodes, access.grants)) throw notFound();
    assertCheck(canResetUser(actor, toActor(user), theirs, access.nodes, access.grants));
    if (id === auth.realUser.id) throw badRequest('Use "Sign out everywhere else" under Your account.');
    const n = db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id).changes;
    audit(db, auth, {
      action: 'user.sign_out',
      entity: 'user',
      entityId: id,
      summary: `Signed ${user.display_name} out everywhere (${n} session${n === 1 ? '' : 's'})`,
    });
    return { ok: true, signedOut: n };
  });

  app.post('/api/users/:id/reset-link', async (req): Promise<CreatedLink> => {
    const auth = requireAuth(req);
    const actor = actorOf(auth);
    const id = idParam((req.params as { id: string }).id);
    const access = new AccessData(db);
    const user = getUser(db, id);
    if (!user) throw notFound();
    const theirs = access.grants.filter((g) => g.userId === id);
    if (!actor.isAdmin && !canSeeUser(actor, theirs, access.nodes, access.grants)) throw notFound();
    assertCheck(canResetUser(actor, toActor(user), theirs, access.nodes, access.grants));
    const { email } = parse(resetLinkSchema, req.body ?? {});
    if (email) {
      assertEmail(config);
      if (!user.email)
        throw badRequest(`${user.display_name} has no email address. Add one, or copy the link instead.`);
    }
    const { token, hash } = newToken();
    const expiresAt = hoursFromNow(config.settings.get('resetHours'));
    db.prepare(
      'INSERT INTO reset_tokens (token_hash, user_id, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?)',
    ).run(hash, id, auth.user.id, now(), expiresAt);
    audit(db, auth, {
      action: 'user.reset_link',
      entity: 'user',
      entityId: id,
      summary: `${email ? 'Emailed' : 'Created'} a password reset link for ${user.display_name}`,
    });
    const link: CreatedLink = { url: `${baseUrl(config, req)}/reset/${token}`, expiresAt };
    if (!email) return link;
    const to = user.email!;
    return emailLink(
      link,
      () =>
        sendMail(
          config,
          resetMessage(config, to, {
            ...link,
            displayName: user.display_name,
            username: user.username,
            requestedBy: auth.realUser.display_name,
          }),
          `a password reset link for ${user.username}`,
        ),
      to,
    );
  });

  // ---- View as ----------------------------------------------------------------------

  app.post('/api/admin/view-as/:id', async (req) => {
    const auth = requireAuth(req);
    requireRealAdmin(auth);
    const id = idParam((req.params as { id: string }).id);
    const target = getUser(db, id);
    if (!target) throw notFound();
    if (id === auth.realUser.id) throw badRequest('You are already yourself.');
    db.prepare('UPDATE sessions SET acting_as_user_id = ? WHERE id = ?').run(id, auth.sessionId);
    audit(
      db,
      { ...auth, user: auth.realUser, readOnly: false },
      {
        action: 'view_as.start',
        entity: 'user',
        entityId: id,
        summary: `Started viewing as ${target.display_name}`,
      },
    );
    return { ok: true };
  });

  app.delete('/api/admin/view-as', async (req) => {
    const auth = requireAuth(req);
    requireRealAdmin(auth);
    db.prepare('UPDATE sessions SET acting_as_user_id = NULL WHERE id = ?').run(auth.sessionId);
    if (auth.readOnly) {
      audit(
        db,
        { ...auth, user: auth.realUser, readOnly: false },
        {
          action: 'view_as.stop',
          entity: 'user',
          entityId: auth.user.id,
          summary: `Stopped viewing as ${auth.user.display_name}`,
        },
      );
    }
    return { ok: true };
  });

  // ---- Activity ---------------------------------------------------------------------

  app.get('/api/activity', async (req): Promise<ActivityItem[]> => {
    const auth = requireAuth(req);
    const actor = actorOf(auth);
    const q = req.query as { locationId?: string; limit?: string; before?: string };
    const limit = Math.min(Math.max(Number(q.limit ?? 100) || 100, 1), 500);
    const access = new AccessData(db);

    const where: string[] = [];
    const params: unknown[] = [];
    // Paging: entries older than the last one already shown.
    if (q.before) {
      where.push('id < ?');
      params.push(idParam(q.before));
    }
    if (q.locationId) {
      const id = idParam(q.locationId);
      const node = access.node(id);
      if (!node || !canView(actor, node, access.grants)) throw notFound();
      where.push('location_path LIKE ?');
      params.push(`%/${id}/%`);
    }
    if (!actor.isAdmin) {
      const scopes = managerScopes(actor, access.grants);
      if (scopes.length === 0) throw forbidden('Only managers can see activity.');
      where.push(`(${scopes.map(() => 'location_path LIKE ?').join(' OR ')})`);
      params.push(...scopes.map((s) => `%/${s.locationId}/%`));
    }
    const rows = db
      .prepare(`SELECT * FROM audit_log ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`)
      .all(...params, limit) as {
      id: number;
      at: string;
      user_id: number | null;
      user_name: string | null;
      acting_as_user_id: number | null;
      acting_as_name: string | null;
      action: string;
      entity: string;
      entity_id: number | null;
      location_id: number | null;
      location_label: string | null;
      summary: string;
    }[];
    // Entries keep the name someone had at the time. Add what they are called now, for people the
    // reader may see (admins are listed to every manager).
    const users = usersById();
    const namesOf = (id: number | null): string[] => {
      const u = id === null ? undefined : users.get(id);
      if (!u) return [];
      const theirs = access.grants.filter((g) => g.userId === u.id);
      if (!actor.isAdmin && !u.is_admin && !canSeeUser(actor, theirs, access.nodes, access.grants)) return [];
      return [u.display_name, ...otherNamesOf(u)];
    };
    const names = new Map(
      [...new Set(rows.flatMap((r) => [r.user_id, r.acting_as_user_id]))].map((id) => [id, namesOf(id)]),
    );
    return rows.map((r) => ({
      id: r.id,
      at: r.at,
      user: r.user_name ?? 'System',
      actingAs: r.acting_as_name,
      names: [...names.get(r.user_id)!, ...names.get(r.acting_as_user_id)!],
      action: r.action,
      entity: r.entity,
      entityId: r.entity_id,
      // Only link to places that still exist and the reader can see.
      locationId:
        r.location_id && access.node(r.location_id) && canView(actor, access.node(r.location_id)!, access.grants)
          ? r.location_id
          : null,
      locationPath: r.location_label,
      summary: r.summary,
    }));
  });
}

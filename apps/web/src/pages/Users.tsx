import { ROLE_LABELS, type CreatedLink, type UserListItem } from '@cbt/core';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api, ApiError } from '../api';
import { useAuthConfig, useCurrentUser } from '../auth';
import { useConfirm } from '../components/ConfirmDialog';
import { useTitle } from '../lib/useTitle';
import { Avatar } from '../components/Avatar';
import { InviteDialog, ManageAccess } from '../components/ManageAccess';
import { PendingInvites } from '../components/PendingInvites';
import { ErrorNote, LinkBox, relativeTime } from '../components/ui';
import { useViewAs } from './Access';
import { ssoName } from './Login';

export function UsersPage() {
  const me = useCurrentUser();
  const config = useAuthConfig();
  const ssoLabel = ssoName(config.data?.oidc.provider).replace(/^single/, 'Single');
  const qc = useQueryClient();
  const users = useQuery({ queryKey: ['users'], queryFn: () => api.get<UserListItem[]>('/api/users'), retry: false });
  const viewAs = useViewAs();
  const confirm = useConfirm();
  useTitle('People');
  const [link, setLink] = useState<{ name: string; link: CreatedLink } | null>(null);
  const [inviting, setInviting] = useState(false);
  const [managing, setManaging] = useState<number | null>(null);
  const [query, setQuery] = useState('');
  const invalidate = () => qc.invalidateQueries({ queryKey: ['users'] });

  const resetLink = useMutation({
    mutationFn: (v: { user: UserListItem; email: boolean }) =>
      api
        .post<CreatedLink>(`/api/users/${v.user.id}/reset-link`, { email: v.email })
        .then((l) => ({ name: v.user.displayName, link: l })),
    onSuccess: setLink,
  });
  const canEmail = !!config.data?.email;
  const update = useMutation({
    mutationFn: (v: { id: number; body: object }) => api.patch(`/api/users/${v.id}`, v.body),
    onSuccess: invalidate,
  });
  const remove = useMutation({ mutationFn: (id: number) => api.del(`/api/users/${id}`), onSuccess: invalidate });
  const totpOff = useMutation({ mutationFn: (id: number) => api.del(`/api/users/${id}/totp`), onSuccess: invalidate });

  if (users.error instanceof ApiError && users.error.status === 403) {
    return (
      <main className="content narrow">
        <h1>People</h1>
        <div className="empty">
          <p>Only managers and admins can see the people list.</p>
        </div>
      </main>
    );
  }

  const isAdmin = me.user.isAdmin && !me.viewingAs;
  const q = query.trim().toLowerCase();
  const shown = (users.data ?? []).filter(
    (u) =>
      !q ||
      [u.displayName, u.username, u.email ?? '', ...u.grants.map((g) => g.locationPath)]
        .join(' ')
        .toLowerCase()
        .includes(q),
  );
  const managed = users.data?.find((u) => u.id === managing) ?? null;
  const canViewAs = me.realUser.isAdmin && !me.viewingAs;

  return (
    <main className="content">
      <div className="page-head">
        <div>
          <h1>People</h1>
          <p className="muted">
            {me.user.isAdmin
              ? 'Everyone with an account.'
              : 'People with access somewhere you manage. You only see their access inside your scope.'}
          </p>
        </div>
        <button type="button" className="btn btn-dark" onClick={() => setInviting(true)}>
          Invite someone
        </button>
      </div>
      {link && (
        <div className="panel stack">
          <span className="strong">Password reset link for {link.name}</span>
          <LinkBox {...link.link} onClose={() => setLink(null)} />
        </div>
      )}
      <ErrorNote
        error={users.error ?? resetLink.error ?? update.error ?? remove.error ?? totpOff.error ?? viewAs.error}
      />
      <PendingInvites />
      <input
        type="search"
        className="people-search"
        placeholder="Find someone by name, username, email or location"
        aria-label="Find someone"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      {managed && (
        <ManageAccess
          user={managed}
          open
          onClose={() => setManaging(null)}
          canEditProfile={(isAdmin || managed.canReset) && managed.id !== me.realUser.id}
        />
      )}
      <InviteDialog open={inviting} onClose={() => setInviting(false)} />
      <div className="table-wrap">
        <table className="table table-cards">
          <thead>
            <tr>
              <th>Person</th>
              <th>Signs in with</th>
              <th>Access</th>
              <th>Last seen</th>
              <th>
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {shown.map((u) => (
              <tr key={u.id} className={u.disabled ? 'is-disabled' : undefined}>
                <td className="cards-head">
                  <div className="person">
                    <Avatar name={u.displayName} url={u.avatarUrl} light />
                    <span className="cell-stack">
                      <span className="strong">
                        {u.displayName}{' '}
                        {u.isAdmin && (
                          <span
                            className="role role-admin"
                            title={u.adminFromGroups ? `An admin because of their ${ssoLabel} groups` : undefined}
                          >
                            {u.adminFromGroups ? 'Admin · group' : 'Admin'}
                          </span>
                        )}
                        {u.disabled && <span className="role">Disabled</span>}
                      </span>
                      <span className="muted small">
                        {u.username}
                        {u.email ? ` · ${u.email}` : ''}
                      </span>
                    </span>
                  </div>
                </td>
                <td data-label="Signs in with">
                  {[
                    u.hasPassword ? (u.totp ? 'Password + code' : 'Password') : null,
                    u.identities.length ? ssoLabel : null,
                  ]
                    .filter(Boolean)
                    .join(' + ') || '—'}
                </td>
                <td data-label="Access">
                  {u.isAdmin ? (
                    'Everywhere'
                  ) : u.grants.length === 0 ? (
                    <span className="muted">No access</span>
                  ) : (
                    <ul className="grant-list">
                      {u.grants.map((g) => (
                        <li key={g.id}>
                          <span className={`role role-${g.role}`}>{ROLE_LABELS[g.role]}</span>{' '}
                          <Link to={`/access?loc=${g.locationId}`}>{g.locationPath}</Link>
                          {g.group && <span className="muted small"> · {g.group} group</span>}
                        </li>
                      ))}
                    </ul>
                  )}
                </td>
                <td data-label="Last seen">{relativeTime(u.lastSeenAt)}</td>
                <td className="actions">
                  {u.id === me.realUser.id && !me.viewingAs && (
                    <Link className="btn btn-sm btn-dark" to="/account">
                      Your profile
                    </Link>
                  )}
                  {u.id !== me.realUser.id && !me.viewingAs && (
                    <button className="btn btn-sm btn-dark" onClick={() => setManaging(u.id)}>
                      Manage
                    </button>
                  )}
                  {canViewAs && u.id !== me.realUser.id && (
                    <button className="btn btn-sm btn-outline" onClick={() => viewAs.mutate(u.id)}>
                      View as
                    </button>
                  )}
                  {u.canReset && u.id !== me.realUser.id && !me.viewingAs && canEmail && u.email && (
                    <button
                      className="btn btn-sm"
                      title={`Email a password reset link to ${u.email}`}
                      disabled={resetLink.isPending}
                      onClick={() => resetLink.mutate({ user: u, email: true })}
                    >
                      Email reset link
                    </button>
                  )}
                  {u.canReset && u.id !== me.realUser.id && !me.viewingAs && (
                    <button className="btn btn-sm" onClick={() => resetLink.mutate({ user: u, email: false })}>
                      {canEmail && u.email ? 'Copy reset link' : 'Reset link'}
                    </button>
                  )}
                  {u.canReset && u.totp && u.id !== me.realUser.id && !me.viewingAs && (
                    <button
                      className="btn btn-sm"
                      onClick={async () => {
                        const ok = await confirm({
                          title: `Turn off two-step sign-in for ${u.displayName}?`,
                          message:
                            'For when they have lost their phone. They can sign in with just their password and set it up again under Account.',
                          confirmLabel: 'Turn off',
                          danger: true,
                        });
                        if (ok) totpOff.mutate(u.id);
                      }}
                    >
                      Turn off 2-step
                    </button>
                  )}
                  {isAdmin && u.id !== me.realUser.id && (
                    <>
                      <button
                        className="btn btn-sm"
                        onClick={async () => {
                          if (
                            u.adminFromGroups &&
                            !(await confirm({
                              title: `Remove admin from ${u.displayName}?`,
                              message: `They are in an admin group in ${ssoLabel}, so they become an admin again the next time they sign in. To stop that, take them out of the group there.`,
                              confirmLabel: 'Remove admin',
                            }))
                          ) {
                            return;
                          }
                          update.mutate({ id: u.id, body: { isAdmin: !u.isAdmin } });
                        }}
                      >
                        {u.isAdmin ? 'Remove admin' : 'Make admin'}
                      </button>
                      <button
                        className="btn btn-sm"
                        onClick={() => update.mutate({ id: u.id, body: { disabled: !u.disabled } })}
                      >
                        {u.disabled ? 'Enable' : 'Disable'}
                      </button>
                      <button
                        className="btn btn-sm btn-danger"
                        onClick={async () => {
                          const ok = await confirm({
                            title: `Delete ${u.displayName}?`,
                            message: 'Their account and all their access are removed. This cannot be undone.',
                            confirmLabel: 'Delete',
                            danger: true,
                          });
                          if (ok) remove.mutate(u.id);
                        }}
                      >
                        Delete
                      </button>
                    </>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </main>
  );
}

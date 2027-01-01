# Configuration

Docker only needs a port and a volume. Everything else is set by an admin on the **Settings**
page, and applies straight away without a restart.

- [Docker variables](#docker-variables)
- [Settings](#settings)
- [Pinning settings with environment variables](#pinning-settings-with-environment-variables)
- [Logs](#logs)
- [Backups](#backups)

## Docker variables

These are read only from the container's environment:

| Variable                           | Default            | Purpose                                                                                                                                                 |
| ---------------------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PORT`                             | `2757`             | Port to listen on.                                                                                                                                      |
| `DATA_DIR`                         | `/data`            | Where `breakers.db` and the `backups` folder live. Mount a volume here.                                                                                 |
| `BASE_PATH`                        | (none)             | Serve the app under a path, e.g. `/breakers`, behind a proxy that forwards the full path. See [Under a path](install.md#under-a-path-such-as-breakers). |
| `TZ`                               | `UTC`              | Time zone for the log and for when daily backups run, e.g. `America/Chicago`.                                                                           |
| `ADMIN_USERNAME`, `ADMIN_PASSWORD` | (none)             | Create the first admin at startup instead of using the setup screen. Ignored once any user exists.                                                      |
| `ANTHROPIC_API_KEY`                | (none)             | Turns on **Import from a photo** (below). Without it the feature is off and nothing is sent anywhere.                                                   |
| `ANTHROPIC_BASE_URL`               | (none)             | Send those requests to your own gateway or proxy instead of `api.anthropic.com`.                                                                        |
| `CLAUDE_MODEL`                     | `claude-haiku-5-5` | Model that reads the photo. Try `claude-sonnet-5-5` if handwriting is read poorly.                                                                      |
| `CLAUDE_TIMEOUT`                   | `90`               | Seconds to wait for a reading.                                                                                                                          |
| `CLAUDE_DAILY_LIMIT`               | `100`              | Most photos read per day, for everyone together. `0` = no limit.                                                                                        |

### Import from a photo (optional)

With `ANTHROPIC_API_KEY` set, the import page can read a photo of a panel schedule (the card inside
the door, or a printed directory) with Anthropic's Claude API and fill the paste box for you. It is
off by default. What to know before turning it on:

- **What is sent:** the photo, scaled down, and nothing else: no names, locations or existing circuits.
  It goes to Anthropic (or to `ANTHROPIC_BASE_URL`), so don't turn it on for sites whose panel
  schedules may not leave the building.
- **Nothing is saved by the reading.** It only fills the import page; the usual column matching and
  review still come before anything changes, and a reading can be wrong, so check it against the photo.
- **Who can use it:** admins and anyone who can edit at least one location. At most 10 photos a minute
  per person, plus the daily limit above.
- **When it can't be reached** (no credit, wrong key, network down) the page says so in plain words and
  pasting or choosing a CSV works as before. After such a failure the app waits a few minutes before
  trying again.

## Settings

Every setting below is on the **Settings** page, grouped the same way. Each can also be
[pinned](#pinning-settings-with-environment-variables) with the variable shown.

### General

| Setting                | Variable     | Default                   | What it does                                                                                                                                 |
| ---------------------- | ------------ | ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| App name               | `APP_NAME`   | `Circuit Breaker Tracker` | Shown in the header, browser tabs and sign-in pages.                                                                                         |
| Public address         | `PUBLIC_URL` | (blank)                   | The address people use, e.g. `https://breakers.example.com`. Used in invite and reset links and QR codes, and required for single sign-on.   |
| Show Gravatar pictures | `GRAVATAR`   | on                        | People with a picture on gravatar.com show it instead of initials. Browsers fetch it from Gravatar, which learns a hash of each email shown. |

While the public address is blank, links and QR codes use whatever address each browser used,
and the log says so at start-up. With `BASE_PATH` set, the public address can include the path
or leave it out (`https://host` and `https://host/breakers` give the same links).

### Sign-in

| Setting                   | Variable            | Default | What it does                                                                                                                 |
| ------------------------- | ------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Allow password sign-in    | `ALLOW_LOCAL_LOGIN` | on      | Off makes everyone except admins use single sign-on. Admins always keep their password, so you cannot lock yourself out.     |
| Stay signed in for (days) | `SESSION_DAYS`      | `30`    | 1–365. How long a sign-in lasts. Applies to new sign-ins.                                                                    |
| Allow API tokens          | `ALLOW_API_TOKENS`  | on      | Lets people make read-only [API tokens](api.md). Off stops every token working until it is turned back on; none are deleted. |

### Single sign-on

See [Sign-in](sign-in.md) for setting up Microsoft Entra ID, Authentik and Keycloak.

| Setting                               | Variable               | Default                | What it does                                                                                                                         |
| ------------------------------------- | ---------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Issuer URL                            | `OIDC_ISSUER`          | (blank)                | The provider's issuer.                                                                                                               |
| Client ID                             | `OIDC_CLIENT_ID`       | (blank)                | From the provider.                                                                                                                   |
| Client secret                         | `OIDC_CLIENT_SECRET`   | (blank)                | From the provider. Stored in the database and never shown again.                                                                     |
| Button text                           | `OIDC_LABEL`           | (blank)                | Text on the sign-in button. Blank picks one from the issuer, e.g. "Sign in with Authentik".                                          |
| Scopes                                | `OIDC_SCOPES`          | `openid profile email` | Add `groups` for providers that need it, such as Authelia or Keycloak.                                                               |
| Groups claim                          | `OIDC_GROUPS_CLAIM`    | `groups`               | The claim listing someone's groups. Dots for a nested claim, e.g. `realm_access.roles`.                                              |
| Admin groups                          | `OIDC_ADMIN_GROUPS`    | (blank)                | Comma-separated. Members are admins, and stop being admins when they leave.                                                          |
| Only allow these groups               | `OIDC_ALLOWED_GROUPS`  | (blank)                | Comma-separated. Single sign-on is refused for anyone in none of them.                                                               |
| Create accounts from groups           | `OIDC_CREATE_ACCOUNTS` | on                     | Makes an account on first sign-in when someone's groups give them access, with no invite needed.                                     |
| Re-check single sign-on every (hours) | `OIDC_RECHECK_HOURS`   | `24`                   | 0–8760. How often a single sign-on sign-in goes back through the provider, when the person next opens the app. `0`: only at sign-in. |
| Sign out of the provider too          | `OIDC_SIGN_OUT`        | off                    | Signing out here also signs the person out at the provider.                                                                          |

Single sign-on is on once the issuer, client ID, client secret **and** the public address
are all filled in. The Settings page then shows the redirect URI, the back-channel logout URI
and the post-logout redirect URI to give the provider; see
[Keeping up with the provider](sign-in.md#keeping-up-with-the-provider).

**Group access** (a group → a role on a location) is on the same page. It is stored in the
database and has no environment variable.

### Invite and reset links

| Setting                           | Variable      | Default | What it does                                     |
| --------------------------------- | ------------- | ------- | ------------------------------------------------ |
| Invite links last (days)          | `INVITE_DAYS` | `7`     | 1–90. How long a new invite link works.          |
| Password reset links last (hours) | `RESET_HOURS` | `48`    | 1–720. How long a new password reset link works. |

### Email

Optional. With it, invites and password reset links can be emailed as well as copied, and
people can reset their own password from the sign-in page. Without it, everything works as
before: links are copied and sent by hand.

| Setting                                      | Variable                         | Default    | What it does                                                                                           |
| -------------------------------------------- | -------------------------------- | ---------- | ------------------------------------------------------------------------------------------------------ |
| SMTP server                                  | `SMTP_HOST`                      | (blank)    | The mail server, e.g. your campus relay or `smtp.example.com`. Blank turns email off.                  |
| Port                                         | `SMTP_PORT`                      | `587`      | Usually 587 with STARTTLS, 465 with TLS, 25 for an internal relay.                                     |
| Encryption                                   | `SMTP_SECURITY`                  | `starttls` | `starttls` (refuses to send if the server cannot upgrade), `tls` (from the start), or `none`.          |
| Username, Password                           | `SMTP_USERNAME`, `SMTP_PASSWORD` | (blank)    | For a server that asks for them. Leave blank for a relay that accepts mail from your network.          |
| Send as                                      | `SMTP_FROM`                      | (blank)    | `breakers@example.com` or `Breaker Tracker <breakers@example.com>`. The server must allow this sender. |
| Let people reset their own password by email | `SELF_SERVICE_RESET`             | on         | Adds **Forgot your password?** to the sign-in page.                                                    |

- Email also needs the **Public address** (under General), because the links in emails are
  opened on other devices. Settings says what is missing, and **Send test email** checks the
  whole thing. The start-up log has an `Email:` line too.
- A mail server with a certificate from your own certificate authority: mount the CA's PEM
  file into the container and set `NODE_EXTRA_CA_CERTS` to its path, e.g.
  `NODE_EXTRA_CA_CERTS=/certs/campus-ca.pem`. There is no option to skip certificate checks.
- Microsoft 365 and Google Workspace have been moving away from username-and-password SMTP.
  If your organisation uses them, ask your email admins for the supported route; an internal
  relay is often simplest.
- **Forgot your password?** only sends to the email address already on the account, only for
  accounts with a password, at most once every 5 minutes per account, and answers the same
  whether or not an account exists. With **Allow password sign-in** off, it works for admins
  only. A reset link never gets around two-step sign-in.

### New panel defaults

Pre-filled when someone adds a panel. People can change them for each panel.

| Setting             | Variable               | Default                 |
| ------------------- | ---------------------- | ----------------------- |
| Spaces              | `DEFAULT_PANEL_SPACES` | `24` (2–84)             |
| Main breaker (amps) | `DEFAULT_MAIN_AMPS`    | `200` (1–4000)          |
| Voltage             | `DEFAULT_VOLTAGE`      | `120/240 V split-phase` |

### Printing and QR codes

| Setting                          | Variable        | Default  | What it does                                                                                             |
| -------------------------------- | --------------- | -------- | -------------------------------------------------------------------------------------------------------- |
| Paper size                       | `PAPER_SIZE`    | `letter` | `letter` or `a4`. The size PDFs start with; people can pick the other when they print.                   |
| Print a QR code on each panel    | `PRINT_QR`      | on       | Scanning it opens the panel. Needs the public address.                                                   |
| Allow public panel pages         | `PUBLIC_PANELS` | on       | Lets managers share a panel from its QR code without sign-in. Off makes every QR code ask for a sign-in. |
| Note at the bottom of every page | `PRINT_NOTE`    | (blank)  | For example who to call before working on a panel.                                                       |

### Network and security

| Setting                    | Variable        | Default | What it does                                                                                                 |
| -------------------------- | --------------- | ------- | ------------------------------------------------------------------------------------------------------------ |
| Behind a reverse proxy     | `TRUST_PROXY`   | off     | Turn on behind Nginx Proxy Manager, SWAG, Caddy or Traefik, so the app sees real client addresses and HTTPS. |
| HTTPS-only sign-in cookies | `COOKIE_SECURE` | `auto`  | `auto` follows the public address (on when it starts with `https://`), or `always` / `never`.                |

### Logging

| Setting    | Variable     | Default | What it does                                                                    |
| ---------- | ------------ | ------- | ------------------------------------------------------------------------------- |
| Log level  | `LOG_LEVEL`  | `info`  | `error`, `warn`, `info` or `debug`. See [Logs](#logs).                          |
| Log format | `LOG_FORMAT` | `text`  | `text` for log viewers such as Unraid's, `json` for Loki, Graylog and the like. |

### Automatic backups

| Setting                  | Variable      | Default | What it does                                                                                         |
| ------------------------ | ------------- | ------- | ---------------------------------------------------------------------------------------------------- |
| Daily backups to keep    | `BACKUP_KEEP` | `14`    | 0–365. `0` turns automatic backups off.                                                              |
| Time of day (hour, 0–23) | `BACKUP_HOUR` | `3`     | In the container's time zone (`TZ`). Missed while the server was off? It runs as soon as it is back. |

## Pinning settings with environment variables

Any setting can be set with its variable. It then wins over the Settings page and shows there
as locked, which suits infrastructure-as-code setups and lets you keep secrets such as
`OIDC_CLIENT_SECRET` out of the database.

```yaml
services:
  breakers:
    image: ghcr.io/rbibby53/circuit-breaker-tracker:latest
    environment:
      PUBLIC_URL: https://breakers.example.com
      TRUST_PROXY: 'true'
      OIDC_ISSUER: https://auth.example.com/application/o/breakers/
      OIDC_CLIENT_ID: breakers
      OIDC_CLIENT_SECRET: ${OIDC_CLIENT_SECRET}
      OIDC_ADMIN_GROUPS: Breaker admins
```

- On/off settings take `true`, `false`, `1`, `0`, `yes`, `no`, `on` or `off`.
- Numbers must be whole and within the range shown above.
- An empty variable counts as not set.
- **A value that is not valid stops the app at start-up**, with a message in the log naming
  the variable and what it must be. Better than starting with a setting you did not mean.

To unpin a setting, remove the variable and recreate the container. The value saved on the
Settings page (or the default) applies again.

## Logs

The container log (Unraid's log viewer, `docker logs`) has one readable line per event, in the
container's time zone (`TZ`):

```
2026-10-11 14:05:09 INFO  Circuit Breaker Tracker 1.1.0 starting · Node v24.21.0 · times in this log are America/Chicago
2026-10-11 14:05:09 INFO  Database /data/breakers.db (1.2 MB, schema 10): 4 people, 31 locations, 6 panels, 212 breakers
2026-10-11 14:05:09 INFO  Sign-in: passwords, Authentik via auth.example.com (admin groups, 2 group access rules) · sessions last 30 days
2026-10-11 14:06:41 INFO  Signed in: ryan (password and two-step code) from 192.168.1.20
2026-10-11 14:07:02 INFO  ryan: Edited panel Main panel: Changed 14 label · Personal › Home › Basement › Utility room
2026-10-11 14:09:15 WARN  POST /api/auth/login → 403 in 98 ms · 192.168.1.31 · Sign-in refused for "sam": wrong password
```

- **Info** (the default) shows the start-up summary, sign-ins and sign-outs, every change (the
  same entries as the Activity page), clean-ups, and any problems with the reason.
- **Debug** adds a line for every request, with who made it: `ryan`, `ryan as sam` while
  viewing as someone, or `ryan's token SysON export` for an [API token](api.md). Health checks
  and static files are never logged.
- Link tokens, API tokens and query strings are never written to the log.
- Set **Log format** to JSON for a log collector.

Both take effect without a restart. **Settings → Logging → Show recent log** lists the last
500 lines, so you can check what happened without opening the container console.

## Backups

Everything is in `/data/breakers.db`.

- **Automatic backups:** a copy is saved every day in `/data/backups`, at 03:00 in the
  container's time zone. The newest 14 are kept. Change both under **Settings → Automatic
  backups**. Each one is logged.
- **Saved backups** are listed under **Settings → Backup**, where you can download one,
  restore from it, or save one now.
- **Download a copy** at any time, even while people are using the app.
- Any file-level backup of the data folder (Unraid appdata backup, restic, Borg…) picks up
  the backups folder as well. The files in `backups` are complete copies; the live
  `breakers.db` may be mid-write, with recent changes still in `breakers.db-wal`.

### Restoring

1. **Settings → Backup**: pick a saved backup, or upload a backup file.
2. The app shows what is in it (people, locations, panels, breakers) before anything changes.
3. Confirm. The current data is saved as `breakers-before-restore-<date>.db` in the data
   folder, then the backup is swapped in without a restart.

Backups from older versions are upgraded on the way in. Everyone is signed out and signs in
with an account from the backup.

To restore by hand instead:

1. Stop the container.
2. Delete `breakers.db-wal` and `breakers.db-shm` from the data folder if they are there. The
   database runs in SQLite's WAL mode, and leftover files from the old database would be
   applied to the new one.
3. Replace `breakers.db` with the backup file, owned by `1000:1000`.
4. Start the container.

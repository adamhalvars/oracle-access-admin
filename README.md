# Oracle Access Admin

**A web UI for managing Oracle users, roles and privileges across prod, test and dev – with an access matrix, Excel reports and an audit log.**

[![CI](https://github.com/adamhalvars/oracle-access-admin/actions/workflows/ci.yml/badge.svg)](https://github.com/adamhalvars/oracle-access-admin/actions/workflows/ci.yml)
![Node.js 22+](https://img.shields.io/badge/node-%3E%3D22-339933?logo=node.js&logoColor=white)
![Oracle Database 12.1+](https://img.shields.io/badge/Oracle%20Database-12.1%2B-F80000?logo=oracle&logoColor=white)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

![The access matrix in a production connection](docs/screenshots/matrix.png)

Granting and removing access in Oracle usually means typing `GRANT` and `REVOKE` in SQL*Plus and then querying `DBA_ROLE_PRIVS`, `DBA_SYS_PRIVS` and `DBA_TAB_PRIVS` to work out who can actually do what. Oracle Access Admin gives you a point-and-click interface instead, follows every role chain to show the *effective* access per schema, and records every change – including the exact SQL it ran.

It is a sibling of [MongoDB Access Admin](https://github.com/adamhalvars/mongo-access-admin) and works the same way.

Run it on your own computer, on a Linux server for the whole team (systemd or Docker), or on OpenShift.

## Features

- **Multiple connections** – prod, test, dev and more; switch in the top menu. Prod is unmistakably red, and every change in prod shows a warning.
- **Users** – create (with tablespace, quota, profile and CREATE SESSION), lock, unlock, change passwords and delete (optionally with CASCADE), with a password generator.
- **Access** – grant and revoke roles, system privileges, object privileges (one object, or every table and view in a schema at once) and, on 23ai, schema privileges. Admin option and grant option included. Always an "are you sure?" step before anything is removed.
- **Roles** – create roles, give them privileges, add users or other roles as members.
- **Access matrix** – users × schemas with the *effective* access (Owner, Write, Read, Other), following roles at every level, ANY privileges, schema privileges and grants to PUBLIC. A System column shows who can escalate (GRANT ANY PRIVILEGE, ALTER USER …). Click a cell to see exactly where the access comes from – "via ROLE_A → ROLE_B" – and remove it from there.
- **Excel report** – one connection or all of them: overview, colour-coded matrix and a filterable details sheet.
- **Audit log** – every change, export and sign-in, with time, connection, target, who did it and the SQL statements that ran. Passwords are never logged.
- **Built-in guide** – how Oracle access works: users and schemas, the three kinds of privileges, roles and PUBLIC, dangerous privileges, ORA- errors.
- **Team mode** – app accounts with Admin, Operator and Viewer roles, HTTPS, lock-out after failed sign-ins.
- **Light and dark theme.**

| Prod is clearly marked | Where does access come from? | Built-in guide |
| --- | --- | --- |
| ![Users in a production connection, dark theme](docs/screenshots/prod-dark.png) | ![Details for one matrix cell](docs/screenshots/cell.png) | ![The guide tab](docs/screenshots/guide.png) |

## Quick start

You need **Node.js 22+** (24 LTS recommended, or Docker) and an account in **Oracle Database 12.1 or later** created with [`sql/create-admin-account.sql`](sql/create-admin-account.sql). No Oracle Client or Instant Client is needed: the app uses node-oracledb in Thin mode.

### One-line install (Linux/macOS)

```bash
curl -fsSL https://raw.githubusercontent.com/adamhalvars/oracle-access-admin/main/install.sh | bash
```

Installs Git and Node.js if they are missing (pacman, apt, dnf, zypper or Homebrew), downloads the app to `~/oracle-access-admin`, and starts it on <http://127.0.0.1:3000>. Run it again to update. It only listens on 127.0.0.1, so it can only be opened on that computer.

To open it from other computers on your network, add `--network`:

```bash
curl -fsSL https://raw.githubusercontent.com/adamhalvars/oracle-access-admin/main/install.sh | bash -s -- --network
```

It then runs on **https://&lt;the computer's IP&gt;:8443** with a self-signed certificate and sign-in. The first time, create the admin account with the setup code printed in the terminal. The setting is saved in `.env`, so `npm start` keeps using it. If it cannot be reached, open the port in the firewall (for example `sudo ufw allow 8443/tcp`). On an existing install you can do the same by hand: `HOST=0.0.0.0 npm start`.

Other options: `--dir ~/apps/oracle-admin`, `--no-start`, or `--server` to install it as a systemd service on Debian/Ubuntu that starts at boot (same as `deploy/install.sh`).

### One-line install (Windows)

In PowerShell (no administrator needed, but Windows may ask for permission when Git or Node.js is installed):

```powershell
irm https://raw.githubusercontent.com/adamhalvars/oracle-access-admin/main/install.ps1 | iex
```

Installs Git and Node.js LTS with `winget` if they are missing, downloads the app to `%USERPROFILE%\oracle-access-admin`, and starts it on <http://127.0.0.1:3000>. Run it again to update. Works in Windows PowerShell 5.1 and PowerShell 7. Details: [Running on Windows](#running-on-windows).

To open it from other computers on your network, add `-Network`:

```powershell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/adamhalvars/oracle-access-admin/main/install.ps1))) -Network
```

### On your own computer

```bash
git clone https://github.com/adamhalvars/oracle-access-admin.git
cd oracle-access-admin
npm install
npm start
```

Open <http://127.0.0.1:3000>, click **Connections** and add your first server: name, environment and connection string. **Test connection** tells you right away whether it works. On your own computer the app only listens on 127.0.0.1 and needs no sign-in.

### On a Linux server (Debian/Ubuntu)

```bash
git clone https://github.com/adamhalvars/oracle-access-admin.git
cd oracle-access-admin
sudo ./deploy/install.sh --hostnames "oracleadmin.example.com,10.0.0.50"
```

Open `https://<server>:8443` and create the first admin with the setup code the installer prints. Details: [Running on a Linux server](#running-on-a-linux-server).

### With Docker

```bash
git clone https://github.com/adamhalvars/oracle-access-admin.git
cd oracle-access-admin
docker compose up -d --build
docker compose logs        # shows the setup code
```

### On OpenShift

```bash
oc new-project oracle-access-admin
oc apply -k openshift/
oc start-build oracle-access-admin --follow
```

Details: [Running on OpenShift](#running-on-openshift).

## Contents

- [Requirements](#requirements)
- [Getting started on your own computer](#getting-started-on-your-own-computer)
- [Running on Windows](#running-on-windows)
- [Running on a Linux server](#running-on-a-linux-server)
- [Running on OpenShift](#running-on-openshift)
- [Connection strings](#connection-strings)
- [The app's Oracle account](#the-apps-oracle-account)
- [How access works in Oracle](#how-access-works-in-oracle)
- [Security](#security)
- [Contributing](#contributing)

## Requirements

- Node.js 22 or newer (24 LTS recommended)
- Oracle Database 12.1 or newer (19c, 21c, 23ai and 26ai included). Schema privileges are offered automatically on 23ai and later.
- One account per database (or per PDB) for the app, see [The app's Oracle account](#the-apps-oracle-account).
- No Oracle Client libraries: node-oracledb runs in Thin mode.

## Getting started on your own computer

```bash
git clone https://github.com/adamhalvars/oracle-access-admin.git
cd oracle-access-admin
npm install
npm start
```

Then open <http://127.0.0.1:3000>. On your own computer the app only listens on 127.0.0.1 and needs no sign-in. Click **Connections** and add your first database: name, environment, connect string, username and password. **Test connection** tells you right away whether it works.

If `npm install` fails with `UNABLE_TO_VERIFY_LEAF_SIGNATURE` (corporate proxy), first run:

```powershell
# Windows PowerShell
$env:NODE_OPTIONS="--use-system-ca"
```

```bash
# Linux/macOS
export NODE_OPTIONS="--use-system-ca"
```

### Upgrading

Run `git pull` and `npm install`, then restart. Your `.env`, `connections.json` and `audit-log.jsonl` are not in Git and are kept.

If `ORACLE_CONNECT_STRING`, `ORACLE_USER` and `ORACLE_PASSWORD` are set in `.env` and there is no `connections.json` yet, they become the connection "Default". Rename it and set the right environment under **Connections → Edit**.

### Trying it without a database

`npm run demo` starts the app against a small in-memory fake Oracle (the same one the tests use), with a few users, roles and grants to click around in. Add a connection with any connect string, user `APP_ADMIN` and password `secret`. Nothing is saved anywhere but the fake.

## Running on Windows

The easiest way is the installer, in PowerShell:

```powershell
irm https://raw.githubusercontent.com/adamhalvars/oracle-access-admin/main/install.ps1 | iex
```

It installs Git and Node.js LTS with `winget` if they are missing, clones the app to `%USERPROFILE%\oracle-access-admin`, runs `npm ci` and starts it. Run it again to update; `.env`, `connections.json` and `audit-log.jsonl` are kept.

Options (pass them with the `& ([scriptblock]::Create((irm ...)))` form shown above, or run the script from a clone with `powershell -ExecutionPolicy Bypass -File .\install.ps1 ...`):

| Option | Meaning |
| --- | --- |
| `-Dir C:\apps\oracle-admin` | Where to put the app |
| `-NoStart` | Install only, do not start the app |
| `-Network` | Reachable from other computers: HTTPS on port 8443 with sign-in (saved in `.env`) |

Without the installer: install [Git](https://git-scm.com/download/win) and [Node.js LTS](https://nodejs.org) (or `winget install Git.Git OpenJS.NodeJS.LTS`), then:

```powershell
git clone https://github.com/adamhalvars/oracle-access-admin.git
cd oracle-access-admin
npm install
npm start
```

Good to know on Windows:

- **Network mode needs openssl** for the self-signed certificate. Git for Windows includes it, and the app finds it there by itself (`C:\Program Files\Git\usr\bin\openssl.exe`). You can also point to another copy with `OPENSSL=C:\path\to\openssl.exe` in `.env`, or use your own certificate with `TLS=files`.
- **Firewall:** to reach it from other computers, allow the port (PowerShell as administrator):
  `New-NetFirewallRule -DisplayName "Oracle Access Admin" -Direction Inbound -Protocol TCP -LocalPort 8443 -Action Allow`
- **"running scripts is disabled on this system"** when you type `npm`: use `npm.cmd start` instead, or allow local scripts once with `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`.
- **Account commands** (with sign-in turned on): `node manage.js list-users`, `node manage.js reset-password <username>`, `node manage.js setup-code`, run in the app folder.

## Running on a Linux server

On a server the app listens on the network, so it always requires **sign-in** and uses **HTTPS**. It creates a self-signed certificate the first time it starts. There are two ways to run it.

### Option 1: systemd service (Debian/Ubuntu)

```bash
git clone https://github.com/adamhalvars/oracle-access-admin.git
cd oracle-access-admin
sudo ./deploy/install.sh --hostnames "oracleadmin.example.com,10.0.0.50"
```

`--hostnames` adds the names and IP addresses people use to reach the server to the certificate. It is optional.

The script:

- installs Node.js if needed (from the distribution, or from NodeSource if the distribution's version is too old) and openssl
- creates the system user `oracleadmin` and copies the app to `/opt/oracle-access-admin`
- creates a hardened systemd service `oracle-access-admin` that starts at boot and can only write to its data directory
- prints the address, the certificate fingerprint and the **one-time setup code** for the first admin

| What | Where |
| --- | --- |
| Settings (port, certificate, sessions) | `/etc/oracle-access-admin/env` |
| Data: connections, audit log, app accounts, certificate | `/var/lib/oracle-access-admin` |
| The app | `/opt/oracle-access-admin` |
| Log | `journalctl -u oracle-access-admin -f` |
| Restart after changing settings | `sudo systemctl restart oracle-access-admin` |

**Update:** `git pull`, then run `sudo ./deploy/install.sh` again. Settings and data are kept.

**Uninstall:** `sudo ./deploy/uninstall.sh` (keeps data) or `sudo ./deploy/uninstall.sh --purge` (deletes everything).

If the firewall is on: `sudo ufw allow 8443/tcp`.

### Option 2: Docker

```bash
git clone https://github.com/adamhalvars/oracle-access-admin.git
cd oracle-access-admin
# Optional: put your server's names/IPs in TLS_HOSTNAMES in docker-compose.yml
docker compose up -d --build
docker compose logs          # shows the setup code and the certificate fingerprint
```

Data lives in the Docker volume `data` (mounted at `/data`). **Update:** `git pull`, then `docker compose up -d --build` again.

If the build fails with certificate errors behind a corporate proxy, add the company's root certificate to the build, or build on a machine outside the proxy.

### First sign-in

1. Open `https://<server>:8443`. The certificate is self-signed, so the browser warns the first time. Check that the SHA-256 fingerprint in the browser's certificate details matches the one the installer/log printed, then continue.
2. Enter the **setup code** from the installer or log, and choose a username and password for the first admin.
3. Click your name at the top right → **Manage app accounts** to add colleagues. Each new account gets a temporary password that must be changed at the first sign-in.

Lost the setup code? `sudo oracle-access-admin setup-code` (service) or `docker compose exec app node manage.js setup-code`.

### App roles

| Role | Can |
| --- | --- |
| Admin | Everything, including connections and app accounts |
| Operator | Create, lock and delete Oracle users, grant and revoke privileges and roles, manage roles, export reports |
| Viewer | Read only: users, roles, matrix, reports and the audit log |

The server enforces the roles; buttons a role cannot use are also hidden.

### Account commands on the server

```bash
# Service
sudo oracle-access-admin list-users
sudo oracle-access-admin reset-password <username>      # prints a temporary password
sudo oracle-access-admin add-user <username> admin|operator|viewer
sudo oracle-access-admin set-role <username> <role>
sudo oracle-access-admin delete-user <username>

# Docker
docker compose exec app node manage.js list-users
docker compose exec app node manage.js reset-password <username>
```

### Settings

| Setting | Default on a server | Meaning |
| --- | --- | --- |
| `HOST` | `0.0.0.0` | Address to listen on. `127.0.0.1` = this computer only |
| `PORT` | `8443` | Port |
| `DATA_DIR` | `/var/lib/oracle-access-admin` (Docker: `/data`) | Where data is stored |
| `AUTH` | `on` | Sign-in. Can only be turned off when `HOST` is `127.0.0.1` |
| `TLS` | `selfsigned` | `selfsigned`, `files` (your own certificate) or `off` (only behind a proxy that does HTTPS) |
| `TLS_HOSTNAMES` | | Extra names/IPs in the self-signed certificate. Delete `DATA_DIR/tls` and restart to recreate it |
| `TLS_CERT_FILE`, `TLS_KEY_FILE` | | Your own certificate and key (PEM) when `TLS=files` |
| `SESSION_IDLE_MINUTES` | `60` | Sign out after this long without activity |
| `SESSION_MAX_HOURS` | `12` | Sign in again after this long regardless |
| `TRUST_PROXY` | | Set when a reverse proxy sits in front (OpenShift: `1`). The client address from `X-Forwarded-For` is then used for lockout and the audit log. `1` = trust one proxy hop |
| `COOKIE_SECURE` | `true` when HTTPS or `TRUST_PROXY` is set | Send the session cookie only over HTTPS |
| `INITIAL_ADMIN_USERNAME`, `INITIAL_ADMIN_PASSWORD` | | Creates the first admin at start-up instead of the setup code (only when there are no accounts). The password must be changed at the first sign-in |

### Backup

Back up the data directory. It contains `connections.json` (with the Oracle passwords), `audit-log.jsonl`, `app-users.json` (hashed passwords) and the certificate. Treat the backup as secret.

### Moving from your own computer

Copy `connections.json` and `audit-log.jsonl` into the data directory and give them to the service user: `sudo chown oracleadmin: /var/lib/oracle-access-admin/*.json*` (service) or `docker compose cp` (Docker).

## Running on OpenShift

Everything for OpenShift is in `openshift/`. OpenShift builds the image from your Git repo (`openshift/Containerfile`, Red Hat UBI 9 + Node.js 24) and runs it with a random user ID, read-only file system and the `restricted-v2` security policy. The route gives HTTPS with the cluster's certificate.

| File | What it is |
|---|---|
| `Containerfile` | Image build (UBI 9 Node.js 24, runs as non-root, port 8080) |
| `buildconfig.yaml`, `imagestream.yaml` | Builds the image from Git into the project |
| `deployment.yaml` | The app: 1 replica, health checks, the data volume |
| `pvc.yaml` | 1 GiB volume for connections, audit log and app accounts |
| `service.yaml`, `route.yaml` | Internal service and the HTTPS address |
| `networkpolicy.yaml` | Only the OpenShift router may reach the app |
| `initial-admin-secret.example.yaml` | Example only – not applied |
| `kustomization.yaml` | Ties it together for `oc apply -k` |

### 1. Put the code in your repo

```bash
cd oracle-access-admin
git remote add origin https://git.example.com/team/oracle-access-admin.git
git push -u origin main
```

Then change `spec.source.git.uri` (and `ref` if your branch is not `main`) in `openshift/buildconfig.yaml`, commit and push.

### 2. Create the project and deploy

```bash
oc login https://api.cluster.example.com:6443
oc new-project oracle-access-admin            # or: oc project <existing project>

# Only if the repo is private (use a personal access token / deploy token):
oc create secret generic git-credentials \
  --from-literal=username=<user> --from-literal=password=<token> \
  --type=kubernetes.io/basic-auth
#   ...and uncomment sourceSecret in openshift/buildconfig.yaml

oc apply -k openshift/
oc start-build oracle-access-admin --follow   # builds the image; the deployment starts by itself afterwards
oc rollout status deploy/oracle-access-admin
oc get route oracle-access-admin -o jsonpath='{.spec.host}{"\n"}'
```

### 3. First sign-in

Either read the one-time setup code from the log and open the route address:

```bash
oc logs deploy/oracle-access-admin | grep -A1 -i "setup code"
```

or create the first admin from a Secret **before** the first start (the password must be changed at first sign-in; delete the secret afterwards):

```bash
oc create secret generic oracle-access-admin-initial-admin \
  --from-literal=username=adam --from-literal=password='<at least 12 characters>'
oc rollout restart deploy/oracle-access-admin
```

### Day-to-day

| What | Command |
|---|---|
| Deploy a new version | `git push`, then `oc start-build oracle-access-admin --follow` (or set up the webhook in `buildconfig.yaml`) |
| Log | `oc logs -f deploy/oracle-access-admin` |
| Reset an app password | `oc exec deploy/oracle-access-admin -- node manage.js reset-password <user>` |
| List app accounts | `oc exec deploy/oracle-access-admin -- node manage.js list-users` |
| Back up the data | `for f in connections.json app-users.json audit-log.jsonl; do oc exec deploy/oracle-access-admin -- cat /data/$f > $f; done` (treat the files as secret) |
| Move data in (e.g. from your own computer) | `oc exec -i deploy/oracle-access-admin -- sh -c 'cat > /data/connections.json' < connections.json` (same for `audit-log.jsonl`), then `oc rollout restart deploy/oracle-access-admin` |
| Remove everything | `oc delete -k openshift/` (also deletes the volume and its data) |

### Good to know

- **One replica only.** Sessions are kept in memory and the data lives on a `ReadWriteOnce` volume, so do not scale up. The deployment uses `Recreate` so the old pod stops before the new one starts.
- **The pod must reach Oracle.** Use the database's host name or SCAN address and service (`dbhost.example.com:1521/HRPDB`). If your cluster restricts outgoing traffic (egress policy / firewall), open the listener port (usually 1521).
- **No internet during the build?** Set the `NPM_REGISTRY` build argument in `buildconfig.yaml` to your internal npm mirror (Nexus/Artifactory). If `registry.access.redhat.com` is blocked, change the two `FROM` lines in the Containerfile to your mirror.
- **Building in CI instead** (GitLab CI, GitHub Actions, Tekton): build `openshift/Containerfile` with the repo root as context, push the image to your registry, remove `buildconfig.yaml` and `imagestream.yaml` from `kustomization.yaml`, remove the trigger annotation from `deployment.yaml` and set the image with the `images:` block in `kustomization.yaml`.
- **Limit who can open it:** uncomment `haproxy.router.openshift.io/ip_whitelist` in `route.yaml`.
- **Own host name:** set `spec.host` in `route.yaml`.
- `networkpolicy.yaml` assumes the default OpenShift router label. If the route answers with "Application is not available", check it first: `oc delete networkpolicy oracle-access-admin-allow-from-router`.

## Connection strings

Each connection has a connect string, a username and a password (the password is stored separately, so special characters need no escaping).

```
dbhost.example.com:1521/HRPDB                         Easy Connect: host:port/service
dbhost.example.com/HRPDB                              port 1521 is the default
tcps://dbhost.example.com:2484/HRPDB                  TLS
(DESCRIPTION=(ADDRESS=(PROTOCOL=TCP)(HOST=dbhost)(PORT=1521))(CONNECT_DATA=(SERVICE_NAME=HRPDB)))
```

A TNS alias works too if `TNS_ADMIN` points at the folder with `tnsnames.ora`.

With multitenant (CDB/PDB), use the **PDB's service**, and add one connection per PDB. If you connect to `CDB$ROOT` the header warns you, because the users you see there are the root's common users.

## The app's Oracle account

Create a dedicated account with [`sql/create-admin-account.sql`](sql/create-admin-account.sql), run as a DBA in each database or PDB:

| Privileges | Needed for |
| --- | --- |
| `CREATE SESSION`, `SELECT_CATALOG_ROLE` | Signing in and reading `DBA_USERS`, `DBA_ROLE_PRIVS`, `DBA_SYS_PRIVS`, `DBA_TAB_PRIVS` … |
| `CREATE USER`, `ALTER USER`, `DROP USER` | Users, passwords, lock/unlock |
| `CREATE ROLE`, `DROP ANY ROLE` | Roles |
| `GRANT ANY ROLE`, `GRANT ANY PRIVILEGE`, `GRANT ANY OBJECT PRIVILEGE` | Granting and revoking |

Together the last rows are effectively DBA power – that is what managing access requires. **For a read-only setup** (matrix, report, audit review) grant only the first row: the header then says *read only* and nothing can be changed. Never use SYS or SYSTEM.

## How access works in Oracle

- A **user is also a schema**: what the user creates belongs to it, and the owner can do anything with its own objects.
- Access comes from three kinds of privileges: **object privileges** (`SELECT ON HR.EMPLOYEES`), **system privileges** (`CREATE SESSION`, `SELECT ANY TABLE`) and, from 23ai, **schema privileges** (`SELECT ANY TABLE ON SCHEMA HR`).
- **Roles** bundle privileges and can contain other roles. Whatever is granted to **PUBLIC**, every account gets.
- Nothing can deny access that something else gives. Grants and revokes of privileges take effect immediately; role changes at the next sign-in or `SET ROLE`.
- GRANT, REVOKE, CREATE and DROP commit by themselves. If one of several statements fails, the earlier ones stay; the error message and the audit log say exactly which ran.

The **Guide** tab in the app explains this in more detail, including the privileges that let someone give themselves more (GRANT ANY …, ALTER USER, CREATE ANY PROCEDURE …).

## How the matrix levels are calculated

| Level | Meaning |
| --- | --- |
| Owner | Owns the schema, or can read, write, change structure and grant access in it (e.g. the `DBA` role) |
| Write | Can read and change data (`INSERT`, `UPDATE`, `DELETE`, or the same `ANY` privileges) |
| Read | Can read data (`SELECT`, `READ`, `SELECT ANY TABLE`) |
| Other | Has privileges but cannot read data, e.g. only `EXECUTE` |
| Striped | Only some objects in the schema (object privileges) |
| +DDL | Can also create, change or drop objects in the schema (`CREATE/ALTER/DROP ANY …`) |
| +access | Can grant access to others (`WITH GRANT OPTION`, `GRANT ANY OBJECT PRIVILEGE` …) |

Columns are the schemas that own objects, except Oracle's own (SYS, SYSTEM …). Oracle-maintained accounts are hidden by default. The row **PUBLIC** shows what every account gets. The **System** column shows Full (can give itself any privilege), Admin (administers the database) or Monitor (reads the dictionary).

The matrix is computed from `DBA_USERS`, `DBA_ROLES`, `DBA_ROLE_PRIVS`, `DBA_SYS_PRIVS`, `DBA_TAB_PRIVS` and (23ai+) `DBA_SCHEMA_PRIVS`. Fine-grained mechanisms – Virtual Private Database policies, Real Application Security, Database Vault, Label Security, privileges inside PL/SQL – are not shown.

## Security

- **`connections.json` contains the passwords to all your databases in plain text.** It stays on the server, is never sent to the browser and is excluded in `.gitignore`. Do not share it, and give the app its own account (see above), never SYS or SYSTEM.
- **No SQL injection through names.** DDL cannot use bind variables, so every user, role, schema and object name is double-quoted and rejected if it contains a double quote or control characters; new user and role names must be plain names; privileges are checked against `SYSTEM_PRIVILEGE_MAP` and a fixed list of object privileges. Dictionary queries use bind variables.
- On your own computer the app only listens on `127.0.0.1`. On a server (`HOST=0.0.0.0`) it refuses to start without sign-in, and uses HTTPS by default.
- App passwords are hashed with scrypt. Sessions use a cookie that JavaScript cannot read (`HttpOnly`, `Secure`, `SameSite=Strict`) and end after 60 minutes without activity. After 5 failed sign-ins for the same account from the same address, sign-in is locked for 15 minutes.
- The service runs as its own user without privileges and can only write to its data directory.
- Requests that change something must come from the app's own page, so other web pages in your browser cannot send changes behind your back.
- Removing access, members and roles requires a confirmation. Deleting users and roles requires typing the name, and CASCADE is a separate, clearly marked choice. The account the app itself is signed in with is marked **you**, and you are warned before removing its access.

## Files

| File | Contents |
| --- | --- |
| `server.js` | Backend (Express) |
| `oracle.js` | Everything that talks to Oracle: pools, dictionary queries, GRANT/REVOKE/CREATE statements |
| `matrix.js` | Works out the effective access per user and schema |
| `sql/create-admin-account.sql` | Creates the app's own Oracle account |
| `test/` | Tests (`npm test`) and the in-memory fake Oracle used by them and by `npm run demo` |
| `report.js` | Builds the Excel report |
| `auth.js` | Sign-in, sessions and app roles |
| `tls.js` | HTTPS certificate |
| `manage.js` | Command line tool for app accounts |
| `healthcheck.js` | Health check for Docker |
| `install.sh`, `install.ps1` | Quick install on your own computer (Linux/macOS and Windows) |
| `deploy/install.sh`, `deploy/uninstall.sh` | Install/remove as a systemd service |
| `Dockerfile`, `docker-compose.yml` | Run with Docker |
| `openshift/` | Containerfile and manifests for OpenShift (see *Running on OpenShift*) |
| `docs/screenshots/` | Screenshots used in this README |
| `.github/workflows/ci.yml` | GitHub Actions: tests, shellcheck, image build |
| `LICENSE`, `SECURITY.md` | MIT license and how to report security problems |
| `public/index.html` | The whole interface |
| `.env.example` | Template for optional settings |
| `connections.json` | Created automatically; your connections |
| `audit-log.jsonl` | Created automatically; the audit log for all connections |
| `app-users.json` | Created automatically on a server; app accounts |

## Contributing

Issues and pull requests are welcome. Please do not post connection strings, passwords or audit logs in issues. To report a security problem, see [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)

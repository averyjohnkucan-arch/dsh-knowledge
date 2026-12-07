# Active Directory access control

v2 authenticates users either with a local admin password (`authMode: local`)
or against Active Directory (`authMode: ad`). In AD mode every search and
document read is checked against the signed-in user's own file access.

## Requirements (reader host)

- Linux host reachable by employees over HTTPS (the panel is same-origin).
- `krb5-user` (provides `kinit`), `python3-samba` (Samba Python bindings),
  `cifs-utils` for mounts, and a working `/etc/krb5.conf` for the realm.
- Domain DNS resolution and time synchronization.
- Read-only SMB mounts of each share for indexing. Indexing uses the service
  account; ACL checks use the *user's* Kerberos ticket at request time.

## Configuration

`authMode: ad` plus one of:

- `adBackend: samba` and `adConfigPath: /etc/knowledge/ad.json`:

```json
{
  "realm": "CORP.EXAMPLE",
  "domainController": "dc01.corp.example",
  "groupPolicyFile": "/etc/knowledge/groups.json",
  "sessionMinutes": 10
}
```

- `adBackend: mock` and `adMockFile: /tmp/ad-mock.json` for development:

```json
{ "users": { "alice@corp.example": { "password": "pw", "groups": ["KB-Readers"], "paths": ["Engineering/**"] } } }
```

`adGroupPolicyFile` may point at the policy file directly (required for the
mock backend).

## Group policy

```json
{
  "read":     ["KB-Readers"],
  "settings": ["KB-Settings-Admins"],
  "sync":     ["KB-Operators"],
  "models":   ["KB-Model-Admins"],
  "policy":   ["KB-Access-Admins"]
}
```

Entries are `sAMAccountName` or SID; nested group membership counts because the
reader evaluates the user's expanded token groups. A user with no group in
`read` cannot search.

## Folder bases and SMB checks

A folder base may carry SMB coordinates:

```json
{ "kind": "folder", "root": "/srv/kb/engineering",
  "smb": { "server": "files01", "share": "Departments", "prefix": "Engineering" } }
```

For each candidate document the reader opens the file over SMB3 **as the
user** (Kerberos, signing and encryption required), reads it, and compares its
SHA-256 with the indexed digest. A stale index, a moved file, or a permission
change therefore cannot leak content: the check fails closed and the hit is
dropped. Folder bases without SMB coordinates are readable by every
authenticated reader.

Results are cached for 60 seconds per (user, document) to bound SMB traffic.

## Sessions

- Local admin: 12 hours.
- AD: `sessionMinutes` (1–15, default 10). The Kerberos ticket lives in the
  reader process only; restarting the Harness ends all AD sessions.
- Switching `authMode` clears every session.

## Limitations

- Credential-based Kerberos form login, not transparent Windows SSO (no
  SPNEGO/Negotiate).
- SMB shares only; NFS and SharePoint use other paths.
- A failed domain/LDAP call hides results rather than granting access.

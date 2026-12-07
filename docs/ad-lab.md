# Local AD lab (Samba DC) — how the real-AD validation was done

A disposable Samba AD domain on the same host proves the Kerberos, LDAP and
SMB paths without needing company infrastructure. Requires root (or sudo).

```bash
sudo apt-get install -y samba samba-ad-dc samba-ad-provision samba-dsdb-modules \
  smbclient krb5-user python3-samba

# 1. Config and provision (paths under /srv/kb-ad)
sudo mkdir -p /srv/kb-ad/{etc,private,state,cache,lock,run}
sudo tee /srv/kb-ad/etc/smb.conf >/dev/null <<'CONF'
[global]
   workgroup = KB
   realm = KB.EXAMPLE
   netbios name = DC1
   server role = dc
   server services = -dns
   private dir = /srv/kb-ad/private
   state directory = /srv/kb-ad/state
   cache directory = /srv/kb-ad/cache
   lock directory = /srv/kb-ad/lock
   pid directory = /srv/kb-ad/run

[netlogon]
   path = /srv/kb-ad/state/sysvol/kb.example/scripts
   read only = no

[sysvol]
   path = /srv/kb-ad/state/sysvol
   read only = no
CONF

sudo samba-tool domain provision --server-role=dc --use-rfc2307 \
  --realm=KB.EXAMPLE --domain=KB --adminpass='KbAdmin!2026x' \
  --dns-backend=SAMBA_INTERNAL --targetdir=/srv/kb-ad -s /srv/kb-ad/etc/smb.conf

# 2. Users and groups
for u in alice bob; do
  sudo samba-tool user create $u "$u-Pw!2026" -s /srv/kb-ad/etc/smb.conf
done
sudo samba-tool group add KB-Readers -s /srv/kb-ad/etc/smb.conf
sudo samba-tool group add KB-Admins -s /srv/kb-ad/etc/smb.conf
sudo samba-tool group addmembers KB-Readers alice,bob -s /srv/kb-ad/etc/smb.conf
sudo samba-tool group addmembers KB-Admins bob -s /srv/kb-ad/etc/smb.conf

# 3. Shares with share-level ACLs
sudo mkdir -p /srv/kb-share/{engineering,hr}
# ... put documents in both directories ...
sudo tee -a /srv/kb-ad/etc/smb.conf >/dev/null <<'CONF'

[Engineering]
   path = /srv/kb-share/engineering
   read only = yes
   valid users = "KB\alice" "KB\bob"

[HR]
   path = /srv/kb-share/hr
   read only = yes
   valid users = "KB\bob"
CONF

# 4. Hosts + Kerberos + DC start
echo "127.0.0.1 dc1.kb.example kb.example" | sudo tee -a /etc/hosts
sudo install -m 644 /srv/kb-ad/etc/krb5.conf /tmp/kb-ad/krb5.conf  # or write one (see below)
sudo nohup /usr/sbin/samba --foreground --no-process-group \
  -s /srv/kb-ad/etc/smb.conf >/tmp/kb-ad/samba.log 2>&1 &

# 5. Start the Harness with the same Kerberos/Samba config paths
export KRB5_CONFIG=/tmp/kb-ad/krb5.conf
export SMB_CONF_PATH=/srv/kb-ad/etc/smb.conf
dsh <profile> --port 3092 --no-open
```

`krb5.conf` used by the lab:

```ini
[libdefaults]
    default_realm = KB.EXAMPLE
    dns_lookup_realm = false
    dns_lookup_kdc = false
    forwardable = true
[realms]
    KB.EXAMPLE = { kdc = 127.0.0.1:88 }
[domain_realm]
    kb.example = KB.EXAMPLE
    .kb.example = KB.EXAMPLE
```

If `kvno ldap/dc1.kb.example` fails with "Server not found in Kerberos
database", register the SPN once:

```bash
sudo samba-tool spn add ldap/dc1.kb.example 'DC1$' -s /srv/kb-ad/etc/smb.conf
```

## What the v2 validation covered

- `kinit alice@KB.EXAMPLE` via the plugin's backend (real KDC).
- Nested LDAP group resolution (`KB-Readers`).
- SMB3 ACL probe per document with the user's ticket
  (`Engineering/travel.md` → allowed, `HR/salaries.md` → denied).
- Search API with `alice`: Engineering hit, HR hidden (`acl.hidden: 1`);
  `bob` (admin): both visible.
- Admin marks the HR base **shared** → alice sees it without a per-file ACL
  grant, while the check still runs.

Stop the lab with `sudo pkill -f '/usr/sbin/samba --foreground'` and remove
`/srv/kb-ad`, `/srv/kb-share` when done.

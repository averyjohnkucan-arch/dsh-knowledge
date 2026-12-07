# SharePoint source

SharePoint bases sync a drive through Microsoft Graph and index supported
files (PDF, Office, text). Permissions are snapshotted per item and enforced
when the signed-in user searches.

## App registration

Create an Entra ID app registration with **application** permission
`Sites.Read.All` (or `Sites.Selected` scoped to the site) and grant admin
consent. Record tenant id, client id and client secret in the panel settings.

Sovereign clouds and test proxies can override the endpoints with
`sharepoint.baseUrl` (e.g. `https://graph.microsoft.us/v1.0`) and
`sharepoint.tokenUrl`. Absent values use the public Graph and login hosts.

## Creating a base

1. Panel → **New base** → **SharePoint**.
2. Paste the site URL, e.g. `https://contoso.sharepoint.com/sites/HR` and press
   **Create**; the panel resolves the site and default drive through Graph.
3. Press **Sync** to run the first delta sync.

## Sync behavior

- Delta queries (`/drives/{id}/root/delta`) page through changes; the delta
  token is stored so later syncs only fetch what changed.
- Files are downloaded and ingested with the same OCR → Markdown pipeline as
  local files.
- Deleting an item in SharePoint removes its document on the next sync.
- Permissions are read from `/items/{id}/permissions` and stored per document
  (role `read`, `write`, `owner`).

## Permission matching

A document is visible when the user's account id or one of the user's groups
matches an ACL entry. Group ids are Entra object ids resolved through Graph
(`/users/{id}/transitiveMemberOf`); on-premises AD SIDs are **not**
translated automatically. Users who sign in with an on-prem account need a
UPN that Graph can resolve, or a mapping layer.

## Limitations

- App-only sync sees everything the app registration can read; enforcement is
  the reader's ACL filter, so keep the app's scope tight.
- Sharing links, sensitivity labels and conditional-access policies are not
  evaluated; only item role assignments are.
- The HTTP client supports absolute `http(s)://` delta links, so local Graph
  fixtures and proxies work; the integration test (`tests/sharepoint-integration.test.mjs`)
  runs the real sync loop against a fixture server, including delta paging,
  content download, permission snapshots and per-user filtering.
- A full delta reset may be required after long offline periods; delete and
  re-sync the base if Microsoft expires the token.

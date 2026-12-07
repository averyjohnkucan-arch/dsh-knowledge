/**
 * Per-user access control for retrieval.
 *
 * Folder sources are checked live against the file server with the signed-in
 * user's Kerberos ticket (SMB3, signing + encryption, digest-verified), so a
 * permission change on the share is honored by the next search. Results are
 * cached briefly per user/document. SharePoint sources use the ACL snapshot
 * recorded at sync time, matched against the user's account and groups.
 * @module dsh-knowledge/knowledge/acl
 */
import type { SessionUser } from '../shared/types.js';
import type { AdBackend } from './auth/ad.js';
import type { Config } from './config.js';
import type { Store } from './store.js';
export interface AclDeps {
    store: Store;
    ad: () => AdBackend | undefined;
    config: () => Config;
    /** Entra group ids for a user, when SharePoint ACLs are in play. */
    entraGroups?: (user: SessionUser) => Promise<string[]>;
}
export declare class AccessController {
    private readonly deps;
    private readonly cache;
    constructor(deps: AclDeps);
    /** Drop cached decisions (base visibility or ACL source changed). */
    clear(): void;
    /** Resolve which of `documentIds` the user may read. */
    allowed(user: SessionUser, documentIds: string[]): Promise<Set<string>>;
    private remember;
}
export declare function setTicket(userId: string, token: string): void;
export declare function ticketFor(user: SessionUser): string;
export declare function clearTicket(userId: string): void;

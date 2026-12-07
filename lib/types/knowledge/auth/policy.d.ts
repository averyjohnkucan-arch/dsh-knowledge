/**
 * Group policy: which AD security groups grant which capability.
 *
 * The policy file is operator-owned JSON (SIDs or sAMAccountName values):
 * ```json
 * { "read": ["KB-Readers"], "settings": ["KB-Settings-Admins"],
 *   "sync": ["KB-Operators"], "models": ["KB-Model-Admins"], "policy": ["KB-Access-Admins"] }
 * ```
 * Membership is resolved against the domain at sign-in (nested groups count).
 * @module dsh-knowledge/knowledge/auth/policy
 */
export interface GroupPolicy {
    read: string[];
    settings: string[];
    sync: string[];
    models: string[];
    policy: string[];
}
export declare const EMPTY_POLICY: GroupPolicy;
export declare function loadPolicy(path: string): Promise<GroupPolicy>;
/** Capabilities granted by the user's groups. */
export declare function permissionsFor(groups: readonly string[], policy: GroupPolicy): string[];

/**
 * Active Directory backend.
 *
 * `SambaAdBackend` is the production implementation: `kinit` obtains a
 * Kerberos ticket for the signing-in user, and a Python worker using Samba's
 * bindings resolves nested group membership (LDAP) and verifies SMB3 file
 * access (signing and encryption required) with the user's own ticket.
 *
 * `MockAdBackend` is a JSON-backed stand-in for development and tests; it
 * implements the same interface so the authentication, policy and retrieval
 * paths run end to end without a domain controller.
 * @module dsh-knowledge/knowledge/auth/ad
 */
export interface Probe {
    server: string;
    share: string;
    parts: string[];
    directory: boolean;
    digest?: string;
}
export interface AdBackend {
    login(username: string, password: string): Promise<{
        principal: string;
        ticket: string;
    }>;
    groups(ticket: string): Promise<string[]>;
    checkAccess(ticket: string, probes: readonly Probe[]): Promise<boolean[]>;
    dispose(ticket: string): Promise<void>;
}
export interface SambaAdOptions {
    realm: string;
    domainController: string;
    /** Group names the policy cares about (resolved to membership). */
    policyGroups: string[];
    kinitPath?: string;
    pythonPath?: string;
    workerPath?: string;
    timeoutMs?: number;
}
export declare class SambaAdBackend implements AdBackend {
    private readonly options;
    constructor(options: SambaAdOptions);
    login(username: string, password: string): Promise<{
        principal: string;
        ticket: string;
    }>;
    groups(ticket: string): Promise<string[]>;
    checkAccess(ticket: string, probes: readonly Probe[]): Promise<boolean[]>;
    dispose(ticket: string): Promise<void>;
    private python;
    private worker;
}
export interface MockUser {
    password: string;
    groups: string[];
    /** Path globs (relative to the share, e.g. "Engineering/**") the user may read. */
    paths: string[];
}
export declare class MockAdBackend implements AdBackend {
    private readonly users;
    static load(file: string): Promise<MockAdBackend>;
    login(username: string, password: string): Promise<{
        principal: string;
        ticket: string;
    }>;
    groups(ticket: string): Promise<string[]>;
    checkAccess(ticket: string, probes: readonly Probe[]): Promise<boolean[]>;
    dispose(): Promise<void>;
    private userFor;
}

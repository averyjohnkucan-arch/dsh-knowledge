/**
 * Local admin credentials: scrypt hash, constant-time verification.
 * @module dsh-knowledge/knowledge/auth/local
 */
export declare function hashPassword(password: string): string;
export declare function verifyPassword(password: string, stored: string): boolean;

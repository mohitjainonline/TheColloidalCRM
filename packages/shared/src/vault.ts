import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * Envelope-style secret vault (AES-256-GCM) for tenant credentials (AI keys, gateway secrets).
 * Stored value layout: iv(12) | authTag(16) | ciphertext. `keyVersion` lives in connections.key_version
 * so keys can be rotated: keep old keys in `keys` until all rows are re-encrypted.
 * Swap this class for a KMS-backed one when moving to a cloud provider.
 */
export class SecretVault {
  private readonly keys = new Map<number, Buffer>();

  constructor(masterKeyBase64: string, public readonly currentVersion = 1, oldKeys: Record<number, string> = {}) {
    this.keys.set(currentVersion, SecretVault.parseKey(masterKeyBase64));
    for (const [v, k] of Object.entries(oldKeys)) this.keys.set(Number(v), SecretVault.parseKey(k));
  }

  private static parseKey(b64: string): Buffer {
    const key = Buffer.from(b64, 'base64');
    if (key.length !== 32) throw new Error('MASTER_KEY must be 32 bytes, base64 encoded');
    return key;
  }

  encrypt(plaintext: string, aad?: string): { data: Buffer; keyVersion: number } {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.keys.get(this.currentVersion)!, iv);
    if (aad) cipher.setAAD(Buffer.from(aad));
    const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    return { data: Buffer.concat([iv, cipher.getAuthTag(), ct]), keyVersion: this.currentVersion };
  }

  /** `aad` (e.g. tenantId:connectionId) binds the secret to its row so it can't be swapped between tenants. */
  decrypt(data: Buffer, keyVersion: number, aad?: string): string {
    const key = this.keys.get(keyVersion);
    if (!key) throw new Error(`Unknown key version ${keyVersion}`);
    const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
    decipher.setAuthTag(data.subarray(12, 28));
    if (aad) decipher.setAAD(Buffer.from(aad));
    return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8');
  }
}

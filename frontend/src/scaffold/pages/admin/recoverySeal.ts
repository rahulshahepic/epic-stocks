import type { RecoveryStatus, SealedRecoveryRequest } from '../../../api.ts'

/** Encrypt only in the operator's browser. No plaintext leaves this function. */
export async function sealRecoveryIdentity(status: RecoveryStatus, run: string, identity: string, mode: 'test' | 'recover' = 'test'): Promise<SealedRecoveryRequest> {
  const challenge = status.worker?.challenge
  const inventory = status.inventory
  if (!challenge || !inventory?.runs.includes(run) || Date.parse(challenge.expires_at) <= Date.now()
    || status.worker?.environment !== status.environment) {
    throw new Error('Refresh and select an exact retained backup run.')
  }
  if (!/^(AGE-SECRET-KEY-1)[0-9A-Z]{58}$/.test(identity)) {
    throw new Error('Enter the single AGE-SECRET-KEY line from your offline identity.')
  }
  if (!globalThis.crypto?.subtle) throw new Error('A secure browser is required to seal the key.')
  const encoder = new TextEncoder()
  const keyBytes = encoder.encode(identity)
  try {
    const publicKey = await crypto.subtle.importKey('spki',
      Uint8Array.from(atob(challenge.public_key), c => c.charCodeAt(0)),
      { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['encrypt'])
    const coords = [status.environment, run, inventory.destination_id, challenge.id]
    if (mode === 'recover') coords.push(mode)
    const label = encoder.encode(coords.join('|'))
    const encrypted = new Uint8Array(await crypto.subtle.encrypt({ name: 'RSA-OAEP', label }, publicKey, keyBytes))
    return { version: 1, environment: status.environment, run_id: run,
      destination_id: inventory.destination_id, challenge_id: challenge.id,
      ...(mode === 'recover' ? { mode } : {}), sealed_identity: btoa(String.fromCharCode(...encrypted)) }
  } finally {
    keyBytes.fill(0)
  }
}

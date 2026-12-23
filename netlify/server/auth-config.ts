// auth-config.ts — the Supabase settings the browser needs to log people in.
//
// The publishable key is designed to be public; what it can reach is limited
// by the database's Row Level Security. A secret or service-role key bypasses
// those rules, so if one is ever pasted into the wrong variable we refuse to
// send it.

import { ApiError } from './api.ts'

function isPublicKey(key: string): boolean {
  if (key.startsWith('sb_publishable_')) return true
  // Older projects use a JWT whose payload names its role.
  try {
    const payload = JSON.parse(Buffer.from(key.split('.')[1] ?? '', 'base64url').toString()) as { role?: unknown }
    return payload.role === 'anon'
  } catch {
    return false
  }
}

export function getAuthConfig(): { url: string; publishableKey: string } {
  const url = process.env.SUPABASE_URL?.trim()
  const publishableKey = process.env.SUPABASE_PUBLISHABLE_KEY?.trim()

  if (!url || !publishableKey) {
    throw new ApiError('upstream', 'Accounts are not set up on this site yet.', 503)
  }
  if (!isPublicKey(publishableKey)) {
    console.error('SUPABASE_PUBLISHABLE_KEY is not a publishable key. Refusing to send it to the browser.')
    throw new ApiError('upstream', 'Accounts are not set up correctly on this site.', 503)
  }
  return { url, publishableKey }
}

// auth.ts — accounts, using Supabase Auth.
//
//   • creates the Supabase client (settings come from /api/auth-config)
//   • log in, register, forgot password and choose-a-new-password screens
//   • the account area in the page header
//
// Supabase stores the session in localStorage and refreshes it, so people stay
// logged in after a reload. Passwords go straight to Supabase and are never
// stored here. If anything in this file fails, search and download still work.

import type { SupabaseClient, User } from '@supabase/supabase-js'
import { api } from './client.ts'

type Mode = 'login' | 'register' | 'forgot' | 'reset'
type Tone = 'error' | 'success'

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T

const MIN_PASSWORD = 8

const SCREENS: Record<Mode, { title: string; intro: string; submit: string; busy: string; links: Mode[] }> = {
  login: {
    title: 'Log in',
    intro: '',
    submit: 'Log in',
    busy: 'Logging in…',
    links: ['register', 'forgot'],
  },
  register: {
    title: 'Create account',
    intro: `Use a password of at least ${MIN_PASSWORD} characters.`,
    submit: 'Create account',
    busy: 'Creating account…',
    links: ['login'],
  },
  forgot: {
    title: 'Reset password',
    intro: 'Enter your email and we’ll send you a link to choose a new password.',
    submit: 'Send reset link',
    busy: 'Sending…',
    links: ['login'],
  },
  reset: {
    title: 'New password',
    intro: `Choose a new password of at least ${MIN_PASSWORD} characters.`,
    submit: 'Save password',
    busy: 'Saving…',
    links: [],
  },
}

let supabase: SupabaseClient
let mode: Mode = 'login'
let busy = false
let currentUserId: string | null = null

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------
function say(id: 'auth-msg' | 'account-msg', text: string, tone: Tone = 'error') {
  const el = $(id)
  el.className = `auth-msg ${tone}`
  el.textContent = text
}

/** Turns a Supabase error into something a person can act on. */
function explain(err: unknown): string {
  const { code, name, message } = (err ?? {}) as { code?: string; name?: string; message?: string }
  switch (code) {
    case 'invalid_credentials':
      return 'Wrong email or password.'
    case 'email_not_confirmed':
      return 'Confirm your email first: open the link we sent you, then log in.'
    case 'user_already_exists':
    case 'email_exists':
      return 'An account with this email already exists. Log in instead.'
    case 'weak_password':
      return message || 'That password is too weak. Try a longer one.'
    case 'same_password':
      return 'Your new password must be different from the old one.'
    case 'email_address_invalid':
      return 'That email address isn’t accepted. Check it for typos.'
    case 'email_address_not_authorized':
      return 'This site can’t send email to that address yet. Please contact the site owner.'
    case 'signup_disabled':
    case 'email_provider_disabled':
      return 'Registration is closed at the moment.'
    case 'over_email_send_rate_limit':
      return 'Too many emails were sent recently. Wait a while and try again.'
    case 'over_request_rate_limit':
      return 'Too many attempts. Wait a few minutes and try again.'
    case 'otp_expired':
      return 'That link has expired or was already used. Request a new one.'
    case 'session_expired':
    case 'session_not_found':
      return 'Your session has expired. Log in again.'
  }
  if (name === 'AuthSessionMissingError') return 'Your session has expired. Request a new reset link.'
  if (name === 'AuthRetryableFetchError') return 'Could not reach the account service. Check your connection and try again.'
  return message || 'Something went wrong. Please try again.'
}

// ---------------------------------------------------------------------------
// Header: who is logged in
// ---------------------------------------------------------------------------
function renderAccount(user: User | null) {
  $('account-out').hidden = user !== null
  $('account-in').hidden = user === null
  $('account-email').textContent = user?.email ?? ''
}

/**
 * Checks that the database trigger created this user's profile. Read only: the
 * app never writes to `profiles`, so it cannot change anyone's role.
 */
async function checkProfile(userId: string) {
  const { data, error } = await supabase.from('profiles').select('id').eq('id', userId).maybeSingle()
  if (currentUserId !== userId) return
  if (error) console.warn('Could not read the user profile:', error.message)
  else if (!data) say('account-msg', 'You’re logged in, but your profile is missing. Please contact the site owner.')
}

// ---------------------------------------------------------------------------
// Dialog
// ---------------------------------------------------------------------------
function setMode(next: Mode) {
  mode = next
  const screen = SCREENS[mode]
  $('auth-title').textContent = screen.title
  $('auth-intro').textContent = screen.intro
  $('auth-intro').hidden = !screen.intro
  $('auth-submit').textContent = screen.submit
  $('auth-email-field').hidden = mode === 'reset'
  $('auth-password-field').hidden = mode === 'forgot'
  $('auth-confirm-field').hidden = mode === 'login' || mode === 'forgot'
  $('auth-password-label').textContent = mode === 'reset' ? 'New password' : 'Password'
  $<HTMLInputElement>('auth-password').autocomplete = mode === 'login' ? 'current-password' : 'new-password'
  $('auth-links').hidden = screen.links.length === 0
  document.querySelectorAll<HTMLElement>('[data-auth-mode]').forEach((link) => {
    link.hidden = !screen.links.includes(link.dataset.authMode as Mode)
  })
  clearPasswords()
  clearFeedback()
}

function clearPasswords() {
  $<HTMLInputElement>('auth-password').value = ''
  $<HTMLInputElement>('auth-confirm').value = ''
}

function clearFeedback() {
  say('auth-msg', '')
  $('auth-resend').hidden = true
  for (const id of ['auth-email', 'auth-password', 'auth-confirm']) $(id).removeAttribute('aria-invalid')
}

function openDialog(next: Mode) {
  if (busy) return
  say('account-msg', '')
  setMode(next)
  const dialog = $<HTMLDialogElement>('auth-dialog')
  if (!dialog.open) dialog.showModal()
  $(next === 'reset' ? 'auth-password' : 'auth-email').focus()
}

const closeDialog = () => $<HTMLDialogElement>('auth-dialog').close()

/** Marks a field as wrong, explains why, and moves the cursor there. */
function invalid(id: string, text: string) {
  $(id).setAttribute('aria-invalid', 'true')
  say('auth-msg', text)
  $(id).focus()
}

/** Runs one request at a time, with the form locked while it's in flight. */
async function whileBusy(task: () => Promise<void>) {
  if (busy) return
  busy = true
  const buttons = document.querySelectorAll<HTMLButtonElement>('#auth-submit, #auth-resend, [data-auth-mode], #logout')
  buttons.forEach((b) => (b.disabled = true))
  try {
    await task()
  } catch (err) {
    say($<HTMLDialogElement>('auth-dialog').open ? 'auth-msg' : 'account-msg', explain(err))
  } finally {
    busy = false
    buttons.forEach((b) => (b.disabled = false))
    $('auth-submit').textContent = SCREENS[mode].submit
  }
}

/** Email links bring people back to this page. */
const returnUrl = () => `${location.origin}/`

async function submit() {
  clearFeedback()
  const email = $<HTMLInputElement>('auth-email').value.trim()
  const password = $<HTMLInputElement>('auth-password').value
  const confirm = $<HTMLInputElement>('auth-confirm').value

  if (mode !== 'reset' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return invalid('auth-email', 'Enter a valid email address.')
  }
  if (mode === 'login' && !password) return invalid('auth-password', 'Enter your password.')
  if (mode === 'register' || mode === 'reset') {
    if (password.length < MIN_PASSWORD) return invalid('auth-password', `Use at least ${MIN_PASSWORD} characters.`)
    if (password !== confirm) return invalid('auth-confirm', 'The passwords don’t match.')
  }

  await whileBusy(async () => {
    $('auth-submit').textContent = SCREENS[mode].busy

    if (mode === 'login') {
      const { error } = await supabase.auth.signInWithPassword({ email, password })
      if (error) {
        $('auth-resend').hidden = error.code !== 'email_not_confirmed'
        throw error
      }
      closeDialog()
      say('account-msg', 'You’re logged in.', 'success')
    } else if (mode === 'register') {
      // No extra user data is sent: the role is up to the database trigger.
      const { data, error } = await supabase.auth.signUp({ email, password, options: { emailRedirectTo: returnUrl() } })
      if (error) throw error
      if (data.session) {
        closeDialog()
        say('account-msg', 'Account created. You’re logged in.', 'success')
      } else {
        // Supabase answers the same way when the email is already registered,
        // so that strangers can't find out who has an account.
        clearPasswords()
        say('auth-msg', `Check ${email} for a link to confirm your account. No email? You may already have an account: log in or reset your password.`, 'success')
      }
    } else if (mode === 'forgot') {
      const { error } = await supabase.auth.resetPasswordForEmail(email, { redirectTo: returnUrl() })
      if (error) throw error
      say('auth-msg', `If ${email} has an account, a reset link is on its way. Check your spam folder too.`, 'success')
    } else {
      const { error } = await supabase.auth.updateUser({ password })
      if (error) throw error
      closeDialog()
      say('account-msg', 'Password changed. You’re logged in.', 'success')
    }
  })
}

// ---------------------------------------------------------------------------
// Email links (confirm account, reset password)
// ---------------------------------------------------------------------------
/** Supabase adds the outcome of an email link after the # in the address. */
function readEmailLink() {
  const params = new URLSearchParams(location.hash.slice(1))
  return {
    type: params.has('access_token') ? params.get('type') : null,
    error: params.has('error') ? { code: params.get('error_code') ?? '', message: params.get('error_description') ?? '' } : null,
  }
}

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------
function wireEvents() {
  $('open-login').addEventListener('click', () => openDialog('login'))
  $('open-register').addEventListener('click', () => openDialog('register'))
  $('auth-cancel').addEventListener('click', closeDialog)
  $('auth-dialog').addEventListener('close', clearPasswords)
  $('auth-form').addEventListener('submit', (e) => {
    e.preventDefault()
    void submit()
  })
  $('auth-links').addEventListener('click', (e) => {
    const next = (e.target as HTMLElement).closest<HTMLElement>('[data-auth-mode]')?.dataset.authMode
    if (next) openDialog(next as Mode)
  })
  $('auth-resend').addEventListener('click', () =>
    whileBusy(async () => {
      const email = $<HTMLInputElement>('auth-email').value.trim()
      const { error } = await supabase.auth.resend({ type: 'signup', email, options: { emailRedirectTo: returnUrl() } })
      if (error) throw error
      say('auth-msg', `If ${email} is waiting to be confirmed, a new link is on its way.`, 'success')
    }),
  )
  $('logout').addEventListener('click', () =>
    whileBusy(async () => {
      say('account-msg', '')
      // "local" logs out this browser only, not the person's other devices.
      const { error } = await supabase.auth.signOut({ scope: 'local' })
      if (error) throw error
      say('account-msg', 'You’re logged out.', 'success')
    }),
  )
}

export async function initAuth() {
  // Read this first: Supabase removes it from the address once it's used.
  const link = readEmailLink()
  try {
    const [config, { createClient }] = await Promise.all([api.authConfig(), import('@supabase/supabase-js')])
    supabase = createClient(config.url, config.publishableKey)
    wireEvents()

    // Fires on load, log in, log out and token refresh, including changes made
    // in another tab. Calling Supabase inside this callback can deadlock, so
    // the profile check is deferred.
    supabase.auth.onAuthStateChange((_event, session) => {
      const user = session?.user ?? null
      renderAccount(user)
      if (user && user.id !== currentUserId) setTimeout(() => void checkProfile(user.id), 0)
      currentUserId = user?.id ?? null
    })

    const { error } = await supabase.auth.initialize()
    if (link.error || (link.type && error)) {
      history.replaceState(null, '', location.pathname + location.search)
      say('account-msg', explain(link.error ?? error))
    } else if (link.type === 'recovery') {
      openDialog('reset')
    } else if (link.type === 'signup') {
      say('account-msg', 'Email confirmed. You’re logged in.', 'success')
    }
  } catch (err) {
    console.error(err)
    say('account-msg', 'Accounts are unavailable right now. You can still search and download.')
  }
}

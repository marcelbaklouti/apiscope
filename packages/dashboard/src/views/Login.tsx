import { Wordmark } from '../components/BrandMark'
import { useState, type FormEvent } from 'react'

function describeLoginFailure(response: Response): string {
  if (response.status === 429) {
    const retryAfterSeconds = Number(response.headers.get('retry-after') ?? '')
    const waitHint = Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0 ? ` Try again in ${retryAfterSeconds} s.` : ' Try again later.'
    return `Too many failed attempts.${waitHint}`
  }
  if (response.status === 401) return 'Wrong username or password.'
  return `Sign-in failed (HTTP ${response.status}).`
}

export function Login({ onAuthenticated }: { onAuthenticated: () => void }) {
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setError(null)
    setSubmitting(true)
    try {
      const response = await fetch('/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username, password })
      })
      if (response.ok) onAuthenticated()
      else setError(describeLoginFailure(response))
    } catch {
      setError('The collector is not reachable.')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="login">
      <div className="login-panel">
        <a className="wordmark-link" href="#/now" aria-label="apiscope">
          <Wordmark />
        </a>
        <h1>Sign in to the collector</h1>
        <form className="login-form" onSubmit={(event) => void submit(event)}>
          <label className="field">
            <span className="field-label">Username</span>
            <input autoComplete="username" value={username} onChange={(event) => setUsername(event.target.value)} />
          </label>
          <label className="field">
            <span className="field-label">Password</span>
            <input type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} />
          </label>
          <button type="submit" className="primary" disabled={submitting}>
            {submitting ? 'Signing in' : 'Sign in'}
          </button>
          <a className="button-link" href="/auth/login">
            Sign in with SSO
          </a>
          {error !== null && (
            <div className="banner" data-kind="error" role="alert">
              {error}
            </div>
          )}
        </form>
      </div>
    </div>
  )
}

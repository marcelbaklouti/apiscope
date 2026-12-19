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
    <div style={{ display: 'grid', placeItems: 'center', height: '100vh' }}>
      <div className="card" style={{ width: 320 }}>
        <h2>apiscope</h2>
        <form style={{ display: 'grid', gap: 8 }} onSubmit={(event) => void submit(event)}>
          <label>
            username <input autoComplete="username" value={username} onChange={(event) => setUsername(event.target.value)} />
          </label>
          <label>
            password{' '}
            <input
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
          </label>
          <button type="submit" className="primary" disabled={submitting}>
            {submitting ? 'signing in' : 'sign in'}
          </button>
          <a href="/auth/login">sign in with SSO</a>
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

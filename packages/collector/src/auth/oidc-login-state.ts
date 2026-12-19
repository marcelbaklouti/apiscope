import { SignJWT, jwtVerify } from 'jose'
import { sessionAlgorithm, sessionIssuer } from './session'

export interface OidcLoginState {
  state: string
  codeVerifier: string
  nonce: string
}

export interface OidcLoginStateCodec {
  seal(loginState: OidcLoginState, ttlSeconds: number): Promise<string>
  open(sealed: string): Promise<OidcLoginState | null>
}

export const oidcLoginStateAudience = 'apiscope-oidc-login'

export function createOidcLoginStateCodec(secret: Uint8Array): OidcLoginStateCodec {
  return {
    async seal(loginState, ttlSeconds) {
      return new SignJWT({ state: loginState.state, codeVerifier: loginState.codeVerifier, nonce: loginState.nonce })
        .setProtectedHeader({ alg: sessionAlgorithm })
        .setIssuer(sessionIssuer)
        .setAudience(oidcLoginStateAudience)
        .setIssuedAt()
        .setExpirationTime(`${ttlSeconds}s`)
        .sign(secret)
    },
    async open(sealed) {
      try {
        const { payload } = await jwtVerify(sealed, secret, {
          algorithms: [sessionAlgorithm],
          issuer: sessionIssuer,
          audience: oidcLoginStateAudience,
          requiredClaims: ['exp', 'iat']
        })
        const { state, codeVerifier, nonce } = payload
        if (typeof state !== 'string' || typeof codeVerifier !== 'string' || typeof nonce !== 'string') return null
        return { state, codeVerifier, nonce }
      } catch {
        return null
      }
    }
  }
}

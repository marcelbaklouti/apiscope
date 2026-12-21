export const PROTOCOL_VERSION = 1
export const BODY_CAPTURE_LIMIT_BYTES = 65536
export const BATCH_FLUSH_INTERVAL_MS = 250
export const BATCH_FLUSH_THRESHOLD = 50
export const DEFAULT_REDACTED_HEADERS = [
  'authorization',
  'cookie',
  'set-cookie',
  'proxy-authorization',
  'x-api-key',
  'api-key',
  'x-auth-token',
  'x-access-token',
  'x-csrf-token',
  'x-xsrf-token',
  'x-amz-security-token',
  'x-goog-api-key',
  'x-amzn-oidc-data',
  'x-ms-client-principal',
  'x-forwarded-client-cert'
] as const
export const DEFAULT_REDACTED_QUERY_PARAMS = [
  'token',
  'access_token',
  'api_key',
  'apikey',
  'key',
  'secret',
  'password',
  'signature',
  'sig',
  'code',
  'auth',
  'authorization',
  'otp',
  'pwd',
  'pw',
  'pass',
  'sid',
  'session',
  'session_id',
  'sessionid',
  'ticket',
  'samlresponse'
] as const
export const FLAMEGRAPH_MAX_DEPTH = 512
export const FLAMEGRAPH_MAX_NODES = 200000
export const ACTUAL_PATH_MAX_LENGTH = 2048
export const ERROR_MESSAGE_MAX_BYTES = 8192
export const ERROR_STACK_MAX_BYTES = 16384
export const DEFAULT_COLLECTOR_ADDRESS = '127.0.0.1:4620'
export const IDENTIFIER_MAX_LENGTH = 128
export const APP_NAME_MAX_LENGTH = 200
export const SHORT_TEXT_MAX_LENGTH = 256
export const URL_MAX_LENGTH = 2048
export const STATEMENT_MAX_LENGTH = 16384
export const HEADER_COUNT_MAX = 256
export const HEADER_VALUE_MAX_LENGTH = 16384
export const VALIDATION_ISSUE_LIMIT = 50
export const BATCH_MAX_SPANS = 10_000
export const BATCH_MAX_CHILD_SPANS = 50_000
export const REGISTRY_MAX_ROUTES = 10_000

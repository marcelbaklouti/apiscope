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
  'x-goog-api-key'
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
  'code'
] as const
export const FLAMEGRAPH_MAX_DEPTH = 512
export const FLAMEGRAPH_MAX_NODES = 200000
export const ACTUAL_PATH_MAX_LENGTH = 2048
export const ERROR_MESSAGE_MAX_BYTES = 8192
export const ERROR_STACK_MAX_BYTES = 16384
export const DEFAULT_COLLECTOR_ADDRESS = '127.0.0.1:4620'

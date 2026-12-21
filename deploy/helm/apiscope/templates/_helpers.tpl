{{- define "apiscope.fullname" -}}
{{- printf "%s-%s" .Release.Name .Chart.Name | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "apiscope.labels" -}}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "apiscope.sessionSecret" -}}
{{- $sessionSecret := toString (required "secrets.sessionSecret is required: generate one with `openssl rand -hex 32` and pass it with --set secrets.sessionSecret=..." .Values.secrets.sessionSecret) -}}
{{- if lt (len $sessionSecret) 32 -}}
{{- fail "secrets.sessionSecret must be at least 32 bytes long: generate one with `openssl rand -hex 32`" -}}
{{- end -}}
{{- if regexMatch "(?i)(change-?me|change_me|replace-?me|placeholder)" $sessionSecret -}}
{{- fail "secrets.sessionSecret is a placeholder value: generate one with `openssl rand -hex 32`" -}}
{{- end -}}
{{- $sessionSecret -}}
{{- end -}}

{{- define "apiscope.liveEventSecret" -}}
{{- $liveEventSecret := toString .Values.secrets.liveEventSecret -}}
{{- if lt (len $liveEventSecret) 32 -}}
{{- fail "secrets.liveEventSecret must be at least 32 bytes long: generate one with `openssl rand -hex 32`" -}}
{{- end -}}
{{- $liveEventSecret -}}
{{- end -}}

{{- define "apiscope.valkeyUrl" -}}
{{- $valkeyUrl := toString (required "valkey.url is required: pass a URL with a password and TLS, such as valkeys://:<password>@valkey:6379. For a Valkey without a password or TLS, also set valkey.allowInsecure=true" .Values.valkey.url) -}}
{{- if not .Values.valkey.allowInsecure -}}
{{- if not (regexMatch "(?i)^(valkeys|rediss)://" $valkeyUrl) -}}
{{- fail "valkey.url must use TLS (valkeys:// or rediss://), because every captured request crosses this connection. Set valkey.allowInsecure=true to accept a plaintext connection" -}}
{{- end -}}
{{- if not (regexMatch "^[^:/?#]+://[^/?#]*:[^/?#]+@[^@/?#]+" $valkeyUrl) -}}
{{- fail "valkey.url must contain a password, such as valkeys://:<password>@valkey:6379, because anyone who can reach Valkey can read every captured request. Set valkey.allowInsecure=true to accept a Valkey without a password" -}}
{{- end -}}
{{- end -}}
{{- $valkeyUrl -}}
{{- end -}}

{{- define "apiscope.requireIngressTls" -}}
{{- if not (or .Values.ingress.tls.enabled .Values.ingress.allowInsecure) -}}
{{- fail "ingress.enabled is true but ingress.tls.enabled is false, so ingest tokens and dashboard passwords would cross the network in cleartext. Set ingress.tls.enabled=true and ingress.tls.secretName, or set ingress.allowInsecure=true to accept that" -}}
{{- end -}}
{{- end -}}

{{- define "apiscope.requireTrustedProxies" -}}
{{- if not .Values.trustedProxies -}}
{{- fail "trustedProxies is required when ingress.enabled is true: list the addresses or CIDR ranges of the ingress controller pods. Without them every visitor shares one login limit, and a single visitor can lock everyone out" -}}
{{- end -}}
{{- end -}}

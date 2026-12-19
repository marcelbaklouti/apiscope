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

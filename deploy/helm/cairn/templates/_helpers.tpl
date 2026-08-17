{{/*
Shared template helpers.

Naming: with `--release-name cairn` the standard Helm fullname collapses to
"cairn" (the release name already contains the chart name), so the Service is
`cairn` and the in-cluster URL is http://cairn:80. Any other release name gives
"<release>-cairn".
*/}}

{{- define "cairn.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "cairn.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- $name := default .Chart.Name .Values.nameOverride -}}
{{- if contains $name .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{- define "cairn.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{/* Labels on every object. */}}
{{- define "cairn.labels" -}}
helm.sh/chart: {{ include "cairn.chart" . }}
{{ include "cairn.selectorLabels" . }}
{{- if .Chart.AppVersion }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
{{- end }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
app.kubernetes.io/part-of: cairn
{{- end -}}

{{/* Immutable selector labels for the server workload. */}}
{{- define "cairn.selectorLabels" -}}
app.kubernetes.io/name: {{ include "cairn.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/component: server
{{- end -}}

{{- define "cairn.runner.fullname" -}}
{{- printf "%s-runner" (include "cairn.fullname" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "cairn.runner.labels" -}}
helm.sh/chart: {{ include "cairn.chart" . }}
{{ include "cairn.runner.selectorLabels" . }}
{{- if .Chart.AppVersion }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
{{- end }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
app.kubernetes.io/part-of: cairn
{{- end -}}

{{- define "cairn.runner.selectorLabels" -}}
app.kubernetes.io/name: {{ include "cairn.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/component: runner
{{- end -}}

{{- define "cairn.serviceAccountName" -}}
{{- if .Values.serviceAccount.create -}}
{{- default (include "cairn.fullname" .) .Values.serviceAccount.name -}}
{{- else -}}
{{- default "default" .Values.serviceAccount.name -}}
{{- end -}}
{{- end -}}

{{/*
Public base URL. Required: Cairn hands this out as the clone URL, the runner
checkout remote and the Entra redirect origin, so a wrong value breaks CI and
sign-in in ways that are hard to spot.
*/}}
{{- define "cairn.baseUrl" -}}
{{- $u := required "baseUrl is required — set it to the public URL users and runners reach (e.g. https://cairn.example.com)" .Values.baseUrl -}}
{{- $u | trimSuffix "/" -}}
{{- end -}}

{{/* Ingress host: explicit value, else the host part of baseUrl (scheme, path and :port stripped). */}}
{{- define "cairn.ingressHost" -}}
{{- if .Values.ingress.host -}}
{{- .Values.ingress.host -}}
{{- else -}}
{{- $h := regexReplaceAll "^[a-zA-Z][a-zA-Z0-9+.-]*://" (include "cairn.baseUrl" .) "" -}}
{{- $h = splitList "/" $h | first -}}
{{- regexReplaceAll ":[0-9]+$" $h "" -}}
{{- end -}}
{{- end -}}

{{- define "cairn.image" -}}
{{- printf "%s:%s" .Values.image.repository (.Values.image.tag | default .Chart.AppVersion | toString) -}}
{{- end -}}

{{- define "cairn.runnerImage" -}}
{{- printf "%s:%s" .Values.runnerImage.repository (.Values.runnerImage.tag | default .Chart.AppVersion | toString) -}}
{{- end -}}

{{/* Name of the Secret holding CAIRN_SECRET_KEY / DATABASE_URL / ... */}}
{{- define "cairn.secretName" -}}
{{- if .Values.existingSecret -}}
{{- .Values.existingSecret -}}
{{- else -}}
{{- include "cairn.fullname" . -}}
{{- end -}}
{{- end -}}

{{/* "true" when at least one inline secret value is set (-> render templates/secret.yaml). */}}
{{- define "cairn.hasInlineSecrets" -}}
{{- $s := .Values.secrets | default dict -}}
{{- if or $s.secretKey $s.databaseUrl $s.entraClientSecret $s.storageConnectionString $s.adminPassword -}}
true
{{- end -}}
{{- end -}}

{{/* "true" when a Secret exists to pull env from (managed by us or by you). */}}
{{- define "cairn.hasSecret" -}}
{{- if or .Values.existingSecret (include "cairn.hasInlineSecrets" .) -}}
true
{{- end -}}
{{- end -}}

{{/* Kubernetes Secret the Key Vault CSI driver syncs into. */}}
{{- define "cairn.keyVaultSecretName" -}}
{{- default (printf "%s-keyvault" (include "cairn.fullname" .)) .Values.keyVault.secretName -}}
{{- end -}}

{{- define "cairn.keyVaultClientId" -}}
{{- default .Values.azure.workloadIdentity.clientId .Values.keyVault.clientId -}}
{{- end -}}

{{- define "cairn.keyVaultTenantId" -}}
{{- default .Values.azure.tenantId .Values.keyVault.tenantId -}}
{{- end -}}

{{/*
Server URL the in-cluster runners register against. Defaults to the ClusterIP
Service. Note that after registering, a runner switches to whatever the server
reports as its own base URL, and clone URLs always come from baseUrl.
*/}}
{{- define "cairn.runnerServerUrl" -}}
{{- if .Values.runners.serverUrl -}}
{{- .Values.runners.serverUrl | trimSuffix "/" -}}
{{- else -}}
{{- printf "http://%s:%v" (include "cairn.fullname" .) .Values.service.port -}}
{{- end -}}
{{- end -}}

{{/* Secret holding the runner registration token (yours, or chart-created). */}}
{{- define "cairn.runner.tokenSecretName" -}}
{{- if .Values.runners.registrationTokenSecret.name -}}
{{- .Values.runners.registrationTokenSecret.name -}}
{{- else -}}
{{- include "cairn.runner.fullname" . -}}
{{- end -}}
{{- end -}}

{{- define "cairn.runner.tokenSecretKey" -}}
{{- default "CAIRN_REGISTRATION_TOKEN" .Values.runners.registrationTokenSecret.key -}}
{{- end -}}

{{/* Full image references. */}}
{{- define "cimigraph.apiImage" -}}
{{ .Values.image.repository }}/api:{{ .Values.image.apiTag }}
{{- end -}}
{{- define "cimigraph.cliImage" -}}
{{ .Values.image.repository }}/cli:{{ .Values.image.cliTag }}
{{- end -}}

{{/* Shared pod security baseline (K02/K03). */}}
{{- define "cimigraph.podSecurity" -}}
automountServiceAccountToken: false
securityContext:
  runAsNonRoot: true
  runAsUser: 1000
  runAsGroup: 1000
  fsGroup: 1000
  seccompProfile:
    type: RuntimeDefault
{{- end -}}

{{/* Container security baseline. */}}
{{- define "cimigraph.containerSecurity" -}}
allowPrivilegeEscalation: false
readOnlyRootFilesystem: true
capabilities:
  drop: ['ALL']
{{- end -}}

{{/* Secret name: created (release-scoped) or operator-managed. */}}
{{- define "cimigraph.secretName" -}}
{{- if .config.create -}}{{ .fullname }}-{{ .name }}{{- else -}}{{ required "missing existing Secret name" .config.existingSecret }}{{- end -}}
{{- end -}}

{{- define "cimigraph.graphEnvironment" -}}
- name: CIMIGRAPH_GRAPH_BACKEND
  value: neo4j
- name: CIMIGRAPH_NEO4J_URL
  valueFrom:
    secretKeyRef:
      name: {{ .Values.neo4j.existingSecret }}
      key: {{ .Values.neo4j.urlKey }}
- name: CIMIGRAPH_NEO4J_PASSWORD
  valueFrom:
    secretKeyRef:
      name: {{ .Values.neo4j.existingSecret }}
      key: {{ .Values.neo4j.passwordKey }}
{{- end -}}

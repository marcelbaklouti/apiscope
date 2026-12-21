# apiscope Helm chart

Runs the apiscope collector with a ClickHouse store, a Valkey live transport and a password-protected dashboard. ClickHouse and Valkey are not part of the chart.

## Install

There is no public collector image. Build it from this repository and push it to a registry your cluster can pull from:

```bash
docker build -t registry.example.com/apiscope-collector:0.2.2 .
docker push registry.example.com/apiscope-collector:0.2.2
```

Write the image name and the credentials to a values file that stays out of version control. `image.tag` defaults to the chart's `appVersion`:

```yaml
image:
  repository: registry.example.com/apiscope-collector
clickhouse:
  url: http://clickhouse:8123
valkey:
  url: valkeys://:<password>@valkey:6379
secrets:
  clickhousePassword: <password>
  sessionSecret: <openssl rand -hex 32>
  dashboardPasswordHash: <argon2id hash>
  liveEventSecret: <openssl rand -hex 32>
  metricsToken: <openssl rand -hex 32>
  ingestTokens:
    web: <openssl rand -hex 32>
```

```bash
helm install apiscope deploy/helm/apiscope --values my-values.yaml
```

Rendering stops with an error that names the setting when a required value is missing or unsafe.

## Valkey

Every captured request crosses the Valkey connection. `valkey.url` therefore needs a password and TLS (`valkeys://` or `rediss://`). The chart stores it in its Secret, never in the ConfigMap or the Deployment. The collector checks the Valkey certificate against the certificate authorities installed in its image, so a certificate from a private CA is rejected.

For a Valkey without TLS or without a password, set `valkey.allowInsecure: true`. Use a password and the network policy below in that case.

`secrets.liveEventSecret` is optional and at least 32 bytes long. With it, collectors sign live events and ignore events that carry no valid signature. During the rollout that adds or changes it, old and new pods do not show each other's live events.

## Ingress

The Ingress is off by default. When you turn it on, TLS is required, because ingest tokens and dashboard passwords cross it:

```yaml
ingress:
  enabled: true
  className: nginx
  host: apiscope.example.com
  tls:
    enabled: true
    secretName: apiscope-tls
trustedProxies:
  - 10.42.0.0/16
```

Adapters then connect to `wss://apiscope.example.com`. `ingress.allowInsecure: true` turns the TLS requirement off.

`ingress.annotations` defaults to `nginx.ingress.kubernetes.io/ssl-redirect: "true"`. Other controllers need their own redirect annotation.

`trustedProxies` lists the addresses or ranges of the ingress controller pods and is required with the Ingress. Without it, the login limit would count every visitor as the same client, and one of them could lock everyone out.

If something other than this Ingress terminates TLS in front of the collector, such as a gateway or a service mesh, set `tlsTerminatedUpstream: true`.

## Network policy

```yaml
networkPolicy:
  enabled: true
  collector:
    from:
      - namespaceSelector:
          matchLabels:
            kubernetes.io/metadata.name: ingress-nginx
  valkey:
    podLabels:
      app.kubernetes.io/name: valkey
```

This limits the collector's port to the listed sources, and Valkey to the collector pods. An empty `collector.from` allows every source. The Valkey policy applies to pods in the release namespace only: set `networkPolicy.valkey.enabled: false` if Valkey runs elsewhere, and list replicas or other clients under `networkPolicy.valkey.additionalFrom`. Network policies need a network plugin that enforces them.

## Rotating credentials

Change the value and run `helm upgrade`. The pods restart whenever the Secret or the ConfigMap changes, so an old token stops working once the rollout completes.

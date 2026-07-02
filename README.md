# Guestbook with Prometheus + Grafana Monitoring

Extends the [Pulumi Kubernetes Guestbook example](https://github.com/pulumi/examples/blob/master/kubernetes-ts-guestbook/README.md) with monitoring:

- **kube-prometheus-stack** (Prometheus Operator + Prometheus + Grafana) deployed via the Pulumi Helm `Release` resource into a `monitoring` namespace.
- The **guestbook application** (Redis leader, Redis follower, PHP/Apache frontend) deployed into a `guestbook` namespace, instrumented with metrics exporters.
- **ServiceMonitor** resources so Prometheus scrapes the guestbook frontend and backend.
- A **Grafana dashboard** (stretch goal) showing request rates and resource usage, auto-imported via the Grafana dashboard sidecar.
- Pulumi **stack outputs** with the Grafana URL and admin credentials.

## How the guestbook exposes metrics

The stock guestbook images don't expose Prometheus metrics natively, so each tier gets a standard exporter sidecar:

| Tier | Exporter | Port | Key metrics |
|---|---|---|---|
| Frontend (PHP/Apache) | `apache_exporter` reading Apache `mod_status` (`/server-status?auto`, localhost-only; `ExtendedStatus` enabled via a mounted ConfigMap) | 9117 | `apache_accesses_total` (request count), `apache_workers` |
| Redis leader + follower | `redis_exporter` | 9121 | `redis_commands_processed_total`, `redis_connected_clients`, `redis_memory_used_bytes` |

Pod-level CPU/memory usage comes from the kubelet/cAdvisor scrape that ships with kube-prometheus-stack.

Two `ServiceMonitor` resources (one per tier) live in the `guestbook` namespace next to the services they select. The Prometheus spec is configured with `serviceMonitorSelectorNilUsesHelmValues: false` so it discovers ServiceMonitors in all namespaces, not just those labeled as part of the Helm release.

Alertmanager is disabled — alerting is out of scope for this exercise.

## Prerequisites

- [Pulumi CLI](https://www.pulumi.com/docs/install/) (v3)
- Node.js 18+
- A Kubernetes cluster reachable via your current kubeconfig context. For a local cluster, [kind](https://kind.sigs.k8s.io/) works well; the provided config maps Grafana's NodePort to localhost:

  ```sh
  kind create cluster --name guestbook --config kind-config.yaml
  ```

## Deploy

```sh
npm install
pulumi stack init dev
pulumi up
```

The deployment takes a few minutes on first run (the monitoring stack pulls several images).

### Configuration (optional)

| Key | Default | Purpose |
|---|---|---|
| `grafanaAdminUser` | `admin` | Grafana admin username |
| `grafanaAdminPassword` | `guestbook-admin` | Grafana admin password |
| `grafanaServiceType` | `NodePort` | Set to `LoadBalancer` on cloud clusters |
| `grafanaNodePort` | `32000` | NodePort used when type is `NodePort` |

Example: `pulumi config set grafanaServiceType LoadBalancer`

## Access Grafana

The stack outputs the access details:

```sh
pulumi stack output grafanaUrl
pulumi stack output grafanaAdminCredentials
```

With the defaults on the provided kind cluster: **http://localhost:32000**, user **admin**, password **guestbook-admin**. On a cloud cluster with `grafanaServiceType=LoadBalancer`, `grafanaUrl` resolves to the load balancer address.

The guestbook dashboard is at **Dashboards → Guestbook Application** (request rate, Redis ops/s, busy workers, pod CPU/memory, Redis clients/memory).

## Verify that metrics are being scraped

1. Generate some traffic so the counters move:

   ```sh
   kubectl -n guestbook port-forward svc/frontend 8080:80 &
   for i in $(seq 1 50); do curl -s localhost:8080 > /dev/null; done
   ```

2. Check the Prometheus targets:

   ```sh
   kubectl -n monitoring port-forward svc/prometheus-operated 9090:9090 &
   ```

   Open http://localhost:9090/targets — the `guestbook-frontend` targets (3 frontend pods) and `guestbook-redis` targets (leader + follower) should all be **UP**.

3. Or query directly:

   ```sh
   curl -s 'localhost:9090/api/v1/query?query=rate(apache_accesses_total{namespace="guestbook"}[2m])' | jq .
   curl -s 'localhost:9090/api/v1/query?query=redis_commands_processed_total{namespace="guestbook"}' | jq .
   ```

4. In Grafana, open the **Guestbook Application** dashboard and watch the frontend request-rate panel respond to the traffic from step 1.

## Production considerations

Choices that are fine for this exercise but would change in a real deployment:

- **Credentials** — the exercise asks for the admin credentials as plain stack outputs. In production the password would be a Pulumi secret (`pulumi config set --secret`) or come from a secrets manager, and Grafana would sit behind SSO/OAuth rather than basic auth on a NodePort.
- **ServiceMonitor discovery** — `serviceMonitorSelectorNilUsesHelmValues: false` lets Prometheus discover ServiceMonitors in any namespace, which keeps ownership with the app namespace here. On a shared/multi-tenant cluster I would scope discovery with explicit label selectors instead.
- **Exporter images** — the canonical `lusitaniae/apache-exporter` image has been removed from Docker Hub, so this uses a version-pinned build from the frozen `bitnamilegacy` archive. In production, exporter images would be mirrored into a private registry and scanned, not pulled from third-party archives at deploy time.
- **Metric fidelity** — `apache_accesses_total` comes from `mod_status`, which also counts the exporter's own scrape requests, so the request rate has a small constant floor (~1 hit per scrape interval). At real traffic volumes this is noise; for exact request accounting the app itself would expose an instrumented `/metrics` endpoint.

## Tear down

```sh
pulumi destroy
kind delete cluster --name guestbook   # if using the local kind cluster
```

## Project layout

```
index.ts                  # all Pulumi resources (namespaces, monitoring stack, guestbook, ServiceMonitors, dashboard)
dashboards/guestbook.json # Grafana dashboard definition
kind-config.yaml          # optional local cluster config (maps Grafana NodePort to localhost)
```

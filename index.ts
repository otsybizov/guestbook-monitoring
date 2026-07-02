// Kubernetes Guestbook with Prometheus + Grafana monitoring.
//
// Extends the Pulumi kubernetes-ts-guestbook example with:
//   - kube-prometheus-stack (Prometheus Operator, Prometheus, Grafana) via Helm
//   - metrics exporter sidecars for the guestbook pods (the stock guestbook
//     images do not expose Prometheus metrics natively):
//       * redis_exporter -> Redis leader and follower (backend)
//       * apache_exporter -> PHP/Apache frontend (via mod_status)
//   - ServiceMonitor resources so Prometheus scrapes the exporters
//   - a Grafana dashboard for guestbook request rates and resource usage
//   - stack outputs with the Grafana URL and admin credentials

import * as fs from "fs";
import * as pulumi from "@pulumi/pulumi";
import * as k8s from "@pulumi/kubernetes";

const config = new pulumi.Config();
const grafanaAdminUser = config.get("grafanaAdminUser") || "admin";
const grafanaAdminPassword = config.get("grafanaAdminPassword") || "guestbook-admin";
// NodePort is the default, so the stack works on local clusters (kind, minikube).
// Set grafanaServiceType=LoadBalancer for cloud clusters.
const grafanaServiceType = config.get("grafanaServiceType") || "NodePort";
const grafanaNodePort = config.getNumber("grafanaNodePort") || 32000;

// ---------------------------------------------------------------------------
// Namespaces
// ---------------------------------------------------------------------------

const appNs = new k8s.core.v1.Namespace("guestbook", {
    metadata: { name: "guestbook" },
});

const monitoringNs = new k8s.core.v1.Namespace("monitoring", {
    metadata: { name: "monitoring" },
});

// ---------------------------------------------------------------------------
// Monitoring stack: Prometheus Operator + Prometheus + Grafana
// ---------------------------------------------------------------------------

const prometheusStack = new k8s.helm.v3.Release("kube-prometheus-stack", {
    // Pin the release name: without it, Pulumi appends a random suffix, and the
    // chart then truncates derived resource names unpredictably.
    name: "kube-prometheus-stack",
    chart: "kube-prometheus-stack",
    version: "65.5.1",
    namespace: monitoringNs.metadata.name,
    repositoryOpts: {
        repo: "https://prometheus-community.github.io/helm-charts",
    },
    values: {
        // Alerting is out of scope for this exercise; keep the footprint small.
        alertmanager: { enabled: false },
        prometheus: {
            prometheusSpec: {
                // Discover ServiceMonitors in all namespaces, not only those
                // labeled with this Helm release (lets the guestbook namespace
                // own its ServiceMonitors).
                serviceMonitorSelectorNilUsesHelmValues: false,
                podMonitorSelectorNilUsesHelmValues: false,
            },
        },
        grafana: {
            adminUser: grafanaAdminUser,
            adminPassword: grafanaAdminPassword,
            service: {
                type: grafanaServiceType,
                nodePort: grafanaServiceType === "NodePort" ? grafanaNodePort : undefined,
            },
        },
    },
});

// ---------------------------------------------------------------------------
// Guestbook application (with metrics exporter sidecars)
// ---------------------------------------------------------------------------

const redisExporter = {
    name: "redis-exporter",
    image: "oliver006/redis_exporter:v1.62.0-alpine",
    ports: [{ name: "metrics", containerPort: 9121 }],
    resources: {
        requests: { cpu: "10m", memory: "32Mi" },
        limits: { cpu: "50m", memory: "64Mi" },
    },
};

// Redis leader.
const redisLeaderLabels = { app: "redis", role: "leader", tier: "backend" };
new k8s.apps.v1.Deployment("redis-leader", {
    metadata: { namespace: appNs.metadata.name, name: "redis-leader" },
    spec: {
        selector: { matchLabels: redisLeaderLabels },
        replicas: 1,
        template: {
            metadata: { labels: redisLeaderLabels },
            spec: {
                containers: [
                    {
                        name: "redis",
                        image: "docker.io/redis:6.0.5",
                        resources: { requests: { cpu: "100m", memory: "100Mi" } },
                        ports: [{ containerPort: 6379 }],
                    },
                    redisExporter,
                ],
            },
        },
    },
});

const redisLeaderService = new k8s.core.v1.Service("redis-leader-svc", {
    metadata: {
        namespace: appNs.metadata.name,
        name: "redis-leader",
        labels: redisLeaderLabels,
    },
    spec: {
        selector: redisLeaderLabels,
        ports: [
            { name: "redis", port: 6379, targetPort: 6379 },
            { name: "metrics", port: 9121, targetPort: 9121 },
        ],
    },
});

// Redis follower (read replica).
const redisFollowerLabels = { app: "redis", role: "follower", tier: "backend" };
new k8s.apps.v1.Deployment("redis-follower", {
    metadata: { namespace: appNs.metadata.name, name: "redis-follower" },
    spec: {
        selector: { matchLabels: redisFollowerLabels },
        replicas: 1,
        template: {
            metadata: { labels: redisFollowerLabels },
            spec: {
                containers: [
                    {
                        name: "redis",
                        image: "us-docker.pkg.dev/google-samples/containers/gke/gb-redis-follower:v2",
                        resources: { requests: { cpu: "100m", memory: "100Mi" } },
                        ports: [{ containerPort: 6379 }],
                    },
                    redisExporter,
                ],
            },
        },
    },
});

const redisFollowerService = new k8s.core.v1.Service("redis-follower-svc", {
    metadata: {
        namespace: appNs.metadata.name,
        name: "redis-follower",
        labels: redisFollowerLabels,
    },
    spec: {
        selector: redisFollowerLabels,
        ports: [
            { name: "redis", port: 6379, targetPort: 6379 },
            { name: "metrics", port: 9121, targetPort: 9121 },
        ],
    },
});

// Apache mod_status config for the frontend: ExtendedStatus adds the request
// counters (Total Accesses, req/s) the exporter needs; /server-status stays
// restricted to localhost so only the sidecar can reach it.
const frontendStatusConf = new k8s.core.v1.ConfigMap("frontend-apache-status", {
    metadata: { namespace: appNs.metadata.name, name: "frontend-apache-status" },
    data: {
        "zz-server-status.conf": `<IfModule mod_status.c>
    ExtendedStatus On
    <Location /server-status>
        SetHandler server-status
        Require local
    </Location>
</IfModule>
`,
    },
});

// PHP/Apache frontend.
const frontendLabels = { app: "guestbook", tier: "frontend" };
new k8s.apps.v1.Deployment("frontend", {
    metadata: { namespace: appNs.metadata.name, name: "frontend" },
    spec: {
        selector: { matchLabels: frontendLabels },
        replicas: 3,
        template: {
            metadata: { labels: frontendLabels },
            spec: {
                containers: [
                    {
                        name: "php-redis",
                        image: "us-docker.pkg.dev/google-samples/containers/gke/gb-frontend:v5",
                        env: [{ name: "GET_HOSTS_FROM", value: "dns" }],
                        resources: { requests: { cpu: "100m", memory: "100Mi" } },
                        ports: [{ containerPort: 80 }],
                        volumeMounts: [
                            {
                                name: "apache-status",
                                mountPath: "/etc/apache2/conf-enabled/zz-server-status.conf",
                                subPath: "zz-server-status.conf",
                            },
                        ],
                    },
                    {
                        name: "apache-exporter",
                        image: "bitnamilegacy/apache-exporter:1.0.10-debian-12-r55",
                        args: ["--scrape_uri=http://localhost/server-status?auto"],
                        ports: [{ name: "metrics", containerPort: 9117 }],
                        resources: {
                            requests: { cpu: "10m", memory: "32Mi" },
                            limits: { cpu: "50m", memory: "64Mi" },
                        },
                    },
                ],
                volumes: [
                    {
                        name: "apache-status",
                        configMap: { name: frontendStatusConf.metadata.name },
                    },
                ],
            },
        },
    },
});

const frontendService = new k8s.core.v1.Service("frontend-svc", {
    metadata: {
        namespace: appNs.metadata.name,
        name: "frontend",
        labels: frontendLabels,
    },
    spec: {
        selector: frontendLabels,
        ports: [
            { name: "http", port: 80, targetPort: 80 },
            { name: "metrics", port: 9117, targetPort: 9117 },
        ],
    },
});

// ---------------------------------------------------------------------------
// ServiceMonitors: tell Prometheus to scrape the guestbook exporters
// ---------------------------------------------------------------------------

// The ServiceMonitor CRD is installed by the kube-prometheus-stack release,
// so these must depend on it.
new k8s.apiextensions.CustomResource(
    "redis-servicemonitor",
    {
        apiVersion: "monitoring.coreos.com/v1",
        kind: "ServiceMonitor",
        metadata: { namespace: appNs.metadata.name, name: "guestbook-redis" },
        spec: {
            selector: { matchLabels: { app: "redis" } },
            endpoints: [{ port: "metrics", interval: "15s" }],
        },
    },
    { dependsOn: [prometheusStack, redisLeaderService, redisFollowerService] },
);

new k8s.apiextensions.CustomResource(
    "frontend-servicemonitor",
    {
        apiVersion: "monitoring.coreos.com/v1",
        kind: "ServiceMonitor",
        metadata: { namespace: appNs.metadata.name, name: "guestbook-frontend" },
        spec: {
            selector: { matchLabels: { app: "guestbook", tier: "frontend" } },
            endpoints: [{ port: "metrics", interval: "15s" }],
        },
    },
    { dependsOn: [prometheusStack, frontendService] },
);

// ---------------------------------------------------------------------------
// Grafana dashboard (stretch goal)
// ---------------------------------------------------------------------------

// The Grafana sidecar shipped with kube-prometheus-stack auto-imports any
// ConfigMap labeled `grafana_dashboard`.
new k8s.core.v1.ConfigMap(
    "guestbook-dashboard",
    {
        metadata: {
            namespace: monitoringNs.metadata.name,
            name: "guestbook-dashboard",
            labels: { grafana_dashboard: "1" },
        },
        data: {
            "guestbook.json": fs.readFileSync("dashboards/guestbook.json", "utf8"),
        },
    },
    { dependsOn: [prometheusStack] },
);

// ---------------------------------------------------------------------------
// Outputs
// ---------------------------------------------------------------------------

// Look up the Grafana service created by the Helm release to build the URL.
const grafanaService = k8s.core.v1.Service.get(
    "grafana-svc",
    pulumi.interpolate`${prometheusStack.status.namespace}/${prometheusStack.status.name}-grafana`,
);

export const grafanaUrl = grafanaService.spec.apply(spec => {
    if (spec.type === "NodePort") {
        const nodePort = spec.ports.find(p => p.port === 80)?.nodePort ?? grafanaNodePort;
        return `http://localhost:${nodePort}  (NodePort ${nodePort} on any cluster node; with the provided kind config this is mapped to localhost)`;
    }
    return grafanaService.status.apply(status => {
        const ingress = status?.loadBalancer?.ingress?.[0];
        const host = ingress?.hostname ?? ingress?.ip ?? "<pending>";
        return `http://${host}`;
    });
});
export const grafanaAdminCredentials = {
    user: grafanaAdminUser,
    password: grafanaAdminPassword,
};
export const frontendServiceName = pulumi.interpolate`${appNs.metadata.name}/${frontendService.metadata.name}`;
// The operator always creates this stable headless service for Prometheus.
export const prometheusServiceName = pulumi.interpolate`${monitoringNs.metadata.name}/prometheus-operated`;

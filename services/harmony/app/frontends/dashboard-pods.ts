import * as k8s from '@kubernetes/client-node';

import { getImageToServiceMap, getServiceName } from '../util/service-images';

// Pod information for the admin dashboard (/admin/dashboard/api/pods), read from the Kubernetes
// API. It is only available where harmony runs in the cluster (or has a kubeconfig, e.g. locally).

// The namespace the harmony services and backend service pods run in
const NAMESPACE = 'harmony';

// How long to wait for the Kubernetes API before reporting pods as unavailable
const K8S_TIMEOUT_MS = 5000;

// Container restarts this recent are counted as recent restarts. Kubernetes only keeps each
// container's last termination, so a container that restarted more than once in the window counts
// once.
export const RECENT_RESTART_MS = 15 * 60_000;

// What the dashboard needs to know about a pod of a backend service or support service, to
// summarize them (the pods themselves aren't returned)
interface PodInfo {
  // the pod's phase, or Terminating for a pod being deleted (which keeps its phase, e.g. Running,
  // until it stops)
  phase: string;
  // whether every container is ready
  ready: boolean;
  // the containers that restarted in the last RECENT_RESTART_MS
  recentRestarts: number;
  ageMs: number | null;
  // the deployment the pod belongs to
  deployment: string | null;
  // when and why a container last terminated (and was restarted), e.g. OOMKilled
  lastRestartAt: string | null;
  lastTerminationReason: string | null;
}

// The replicas the horizontal pod autoscalers of a service's deployments want, summed
export interface ReplicaTargets {
  current: number;
  desired: number;
  min: number;
  max: number;
}

// The pods of a service
export interface PodGroup {
  name: string;
  total: number;
  // pods that are running, and not being deleted
  running: number;
  pending: number;
  // pods being deleted - e.g. scaled down, or replaced by a rollout
  terminating: number;
  // pods in any other phase (failed, succeeded, unknown)
  other: number;
  ready: number;
  // the containers that restarted in the last RECENT_RESTART_MS, and the reasons they stopped
  recentRestarts: number;
  recentRestartReasons: Record<string, number>;
  oldestAgeMs: number | null;
  // the deployments of the service's pods
  deployments: string[];
  // the autoscalers' targets for those deployments, or null if they have none (or the autoscalers
  // couldn't be read)
  replicas: ReplicaTargets | null;
}

export interface DashboardPods {
  available: boolean;
  // why pod information isn't available
  reason?: string;
  recentRestartMs: number;
  services: PodGroup[];
  supportServices: PodGroup[];
}

// The Kubernetes clients, created on first use and reused (the kubeconfig is read when created)
let clients: { coreApi: k8s.CoreV1Api, autoscalingApi: k8s.AutoscalingV2Api } | undefined;

/**
 * Gets the Kubernetes clients
 *
 * @returns the clients
 */
function getClients(): { coreApi: k8s.CoreV1Api, autoscalingApi: k8s.AutoscalingV2Api } {
  if (!clients) {
    const kc = new k8s.KubeConfig();
    kc.loadFromDefault();
    clients = { coreApi: kc.makeApiClient(k8s.CoreV1Api), autoscalingApi: kc.makeApiClient(k8s.AutoscalingV2Api) };
  }
  return clients;
}

/**
 * Waits for a Kubernetes API request, giving up after K8S_TIMEOUT_MS
 *
 * @param request - the request
 * @returns the response
 */
async function withTimeout<T>(request: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('timed out waiting for the Kubernetes API')), K8S_TIMEOUT_MS);
  });
  try {
    return await Promise.race([request, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Lists the pods in the harmony namespace, with one request. The dashboard API caches the result
 * (see cached() in dashboard-api.ts) for DASHBOARD_CACHE_TTL_MS, shared by every viewer, so this is
 * called at most about once per cache period per harmony process - the work scheduler lists every
 * pod in the namespace far more often.
 *
 * @returns the pods
 */
export async function listPods(): Promise<k8s.V1Pod[]> {
  return (await withTimeout(getClients().coreApi.listNamespacedPod({ namespace: NAMESPACE }))).items;
}

/**
 * Lists the horizontal pod autoscalers in the harmony namespace, with one request (cached with the
 * pods)
 *
 * @returns the autoscalers
 */
export async function listAutoscalers(): Promise<k8s.V2HorizontalPodAutoscaler[]> {
  return (await withTimeout(
    getClients().autoscalingApi.listNamespacedHorizontalPodAutoscaler({ namespace: NAMESPACE }))).items;
}

/**
 * Gets the deployment of a pod: its replica set's name without the pod template hash
 *
 * @param pod - the pod
 * @returns the deployment's name, or null if the pod isn't from a deployment
 */
function deploymentOf(pod: k8s.V1Pod): string | null {
  const owner = pod.metadata?.ownerReferences?.find((o) => o.kind === 'ReplicaSet');
  const hash = pod.metadata?.labels?.['pod-template-hash'];
  if (!owner) {
    return null;
  }
  return hash && owner.name.endsWith(`-${hash}`) ? owner.name.slice(0, -(hash.length + 1)) : owner.name;
}

/**
 * Gets what the dashboard needs to know about a pod
 *
 * @param pod - the pod
 * @param now - the current time
 * @returns the pod info
 */
function podInfo(pod: k8s.V1Pod, now: Date): PodInfo {
  const statuses = pod.status?.containerStatuses ?? [];
  const startedAt = pod.status?.startTime ? new Date(pod.status.startTime) : null;
  // the container that terminated most recently
  let lastRestart: { at: Date, reason: string | null } | null = null;
  let recentRestarts = 0;
  for (const status of statuses) {
    const terminated = status.lastState?.terminated;
    const at = terminated?.finishedAt ? new Date(terminated.finishedAt) : null;
    if (at) {
      if (now.getTime() - at.getTime() <= RECENT_RESTART_MS) {
        recentRestarts += 1;
      }
      if (!lastRestart || at > lastRestart.at) {
        lastRestart = { at, reason: terminated.reason ?? null };
      }
    }
  }
  return {
    phase: pod.metadata?.deletionTimestamp ? 'Terminating' : (pod.status?.phase ?? 'Unknown'),
    ready: statuses.length > 0 && statuses.every((s) => s.ready),
    recentRestarts,
    ageMs: startedAt ? Math.max(0, now.getTime() - startedAt.getTime()) : null,
    deployment: deploymentOf(pod),
    lastRestartAt: lastRestart?.at.toISOString() ?? null,
    lastTerminationReason: lastRestart?.reason ?? null,
  };
}

/**
 * Summarizes the pods of a group
 *
 * @param name - the group's name
 * @param pods - the pods
 * @param autoscalers - the autoscalers by the name of the deployment they scale, or null if they
 * couldn't be read
 * @param now - the current time
 * @returns the group
 */
function podGroup(
  name: string, pods: PodInfo[], autoscalers: Map<string, k8s.V2HorizontalPodAutoscaler> | null, now: Date,
): PodGroup {
  const recentRestartReasons: Record<string, number> = {};
  for (const pod of pods) {
    const recent = pod.lastRestartAt && now.getTime() - new Date(pod.lastRestartAt).getTime() <= RECENT_RESTART_MS;
    if (recent) {
      const reason = pod.lastTerminationReason ?? 'Unknown';
      recentRestartReasons[reason] = (recentRestartReasons[reason] ?? 0) + 1;
    }
  }
  const deployments = [...new Set(pods.map((p) => p.deployment).filter((d) => d !== null))].sort();
  let replicas: ReplicaTargets | null = null;
  for (const deployment of deployments) {
    const hpa = autoscalers?.get(deployment);
    if (hpa) {
      replicas ??= { current: 0, desired: 0, min: 0, max: 0 };
      replicas.current += hpa.status?.currentReplicas ?? 0;
      replicas.desired += hpa.status?.desiredReplicas ?? 0;
      replicas.min += hpa.spec?.minReplicas ?? 1;
      replicas.max += hpa.spec?.maxReplicas ?? 0;
    }
  }
  const ages = pods.map((p) => p.ageMs).filter((a) => a !== null);
  return {
    name,
    total: pods.length,
    running: pods.filter((p) => p.phase === 'Running').length,
    pending: pods.filter((p) => p.phase === 'Pending').length,
    terminating: pods.filter((p) => p.phase === 'Terminating').length,
    other: pods.filter((p) => !['Running', 'Pending', 'Terminating'].includes(p.phase)).length,
    ready: pods.filter((p) => p.ready && p.phase !== 'Terminating').length,
    recentRestarts: pods.reduce((sum, p) => sum + p.recentRestarts, 0),
    recentRestartReasons,
    oldestAgeMs: ages.length > 0 ? Math.max(...ages) : null,
    deployments,
    replicas,
  };
}

/**
 * Groups pods into the backend services (whose pods run a service image, matched as the work
 * scheduler matches them) and the support services (by their name or app label)
 *
 * @param pods - the pods
 * @param autoscalers - the horizontal pod autoscalers, or null if they couldn't be read
 * @param now - the current time
 * @returns the pods by service
 */
export function groupPods(
  pods: k8s.V1Pod[], autoscalers: k8s.V2HorizontalPodAutoscaler[] | null, now: Date,
): Omit<DashboardPods, 'available' | 'recentRestartMs'> {
  const imageToServiceMap = getImageToServiceMap();
  const serviceNames = new Set(Object.values(imageToServiceMap));
  const services = new Map<string, PodInfo[]>();
  const support = new Map<string, PodInfo[]>();
  const add = (groups: Map<string, PodInfo[]>, name: string, info: PodInfo): void => {
    if (!groups.has(name)) {
      groups.set(name, []);
    }
    groups.get(name).push(info);
  };
  for (const pod of pods) {
    const containers = pod.spec?.containers ?? [];
    // service pods run the service image in their worker container, alongside the service runner
    const serviceContainer = containers.find((c) => c.image && serviceNames.has(getServiceName(imageToServiceMap, c.image)))
      ?? containers.find((c) => c.name === 'worker' && c.image);
    if (serviceContainer) {
      add(services, getServiceName(imageToServiceMap, serviceContainer.image), podInfo(pod, now));
    } else {
      const labels = pod.metadata?.labels ?? {};
      add(support, labels.name ?? labels.app ?? 'other', podInfo(pod, now));
    }
  }
  const byDeployment = autoscalers === null ? null : new Map(
    autoscalers.filter((a) => a.spec?.scaleTargetRef?.kind === 'Deployment')
      .map((a) => [a.spec.scaleTargetRef.name, a]));
  const toGroups = (groups: Map<string, PodInfo[]>): PodGroup[] => [...groups.entries()]
    .map(([name, infos]) => podGroup(name, infos, byDeployment, now))
    .sort((a, b) => a.name.localeCompare(b.name));
  return { services: toGroups(services), supportServices: toGroups(support) };
}

// so tests can stub the Kubernetes API
export const exportedForTesting = { listPods, listAutoscalers };

/**
 * Gets the pods of the backend services and support services, or why they aren't available. The
 * autoscalers are optional - without them the pods are still shown, without replica targets.
 *
 * @returns the pods
 */
export async function getDashboardPods(): Promise<DashboardPods> {
  const now = new Date();
  try {
    const [pods, autoscalers] = await Promise.all([
      exportedForTesting.listPods(),
      exportedForTesting.listAutoscalers().catch((): null => null),
    ]);
    return { available: true, recentRestartMs: RECENT_RESTART_MS, ...groupPods(pods, autoscalers, now) };
  } catch (e) {
    return {
      available: false,
      reason: `Pod information is not available: ${e?.message ?? e}`,
      recentRestartMs: RECENT_RESTART_MS,
      services: [],
      supportServices: [],
    };
  }
}

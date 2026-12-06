import fs from 'node:fs';
import path from 'node:path';
import { getSanitizedEnvStatus, resolveDataDir } from './envManager';

export interface ProjectRecord {
  id: string;
  name: string;
  slug: string;
  packageId: string;
  platform: 'web' | 'android' | 'hybrid';
  source: 'scratch' | 'github';
  repoUrl?: string;
  language?: string;
  description: string;
  workspacePath: string;
  version: string;
  status: 'ready' | 'building' | 'built' | 'error';
  lastBuildId?: string;
  webhookUrl?: string;
  webhookEnabled?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface BuildRecord {
  id: string;
  projectId: string;
  projectName: string;
  slug: string;
  packageId: string;
  version: string;
  target: 'web' | 'apk' | 'aab';
  status: 'running' | 'completed' | 'requires_sdk' | 'failed';
  signed: boolean;
  signatureLabel: string;
  artifactName?: string;
  artifactPath?: string;
  downloadUrl?: string;
  shareUrl?: string;
  sha256?: string;
  fileSizeBytes?: number;
  logs: string[];
  createdAt: string;
  finishedAt?: string;
}

export interface WebhookConfig {
  id: string;
  projectId: string;
  enabled: boolean;
  endpointUrl: string;
  event: 'build_completed' | 'one_time_payment';
  lastTriggeredAt?: string;
  lastStatus?: number;
}

interface StoreShape {
  projects: ProjectRecord[];
  builds: BuildRecord[];
  webhooks: WebhookConfig[];
}

function getStorePath(): string {
  return path.join(resolveDataDir(), 'tug777-store.json');
}

function readDiskStore(): StoreShape {
  const file = getStorePath();
  if (!fs.existsSync(file)) {
    return { projects: [], builds: [], webhooks: [] };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) as Partial<StoreShape>;
    return {
      projects: Array.isArray(parsed.projects) ? parsed.projects : [],
      builds: Array.isArray(parsed.builds) ? parsed.builds : [],
      webhooks: Array.isArray(parsed.webhooks) ? parsed.webhooks : [],
    };
  } catch {
    return { projects: [], builds: [], webhooks: [] };
  }
}

function writeDiskStore(data: StoreShape): void {
  const file = getStorePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2), { mode: 0o600 });
}

async function syncRecordToPocketBase(
  collection: 'tug777_projects' | 'tug777_builds' | 'tug777_webhooks',
  payload: Record<string, unknown>,
): Promise<boolean> {
  const env = getSanitizedEnvStatus();
  const base = env.PB_URL.replace(/\/+$/, '');
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1800);
    const res = await fetch(`${base}/api/collections/${collection}/records`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    clearTimeout(timer);
    return res.ok;
  } catch {
    return false;
  }
}

export async function listProjects(): Promise<ProjectRecord[]> {
  const store = readDiskStore();
  return store.projects.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export async function getProjectById(id: string): Promise<ProjectRecord | undefined> {
  const store = readDiskStore();
  return store.projects.find((p) => p.id === id || p.slug === id);
}

export async function upsertProject(project: ProjectRecord): Promise<ProjectRecord> {
  const store = readDiskStore();
  const idx = store.projects.findIndex((p) => p.id === project.id || p.slug === project.slug);
  if (idx >= 0) {
    store.projects[idx] = project;
  } else {
    store.projects.unshift(project);
  }
  writeDiskStore(store);
  void syncRecordToPocketBase('tug777_projects', {
    external_id: project.id,
    name: project.name,
    slug: project.slug,
    package_id: project.packageId,
    platform: project.platform,
    source: project.source,
    repo_url: project.repoUrl || '',
    version: project.version,
    status: project.status,
  });
  return project;
}

export async function listBuilds(projectId?: string): Promise<BuildRecord[]> {
  const store = readDiskStore();
  const list = projectId
    ? store.builds.filter((b) => b.projectId === projectId)
    : store.builds;
  return list.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function getBuildById(buildId: string): Promise<BuildRecord | undefined> {
  const store = readDiskStore();
  return store.builds.find((b) => b.id === buildId);
}

export async function upsertBuild(build: BuildRecord): Promise<BuildRecord> {
  const store = readDiskStore();
  const idx = store.builds.findIndex((b) => b.id === build.id);
  if (idx >= 0) {
    store.builds[idx] = build;
  } else {
    store.builds.unshift(build);
  }
  writeDiskStore(store);
  void syncRecordToPocketBase('tug777_builds', {
    external_id: build.id,
    project_id: build.projectId,
    version: build.version,
    target: build.target,
    status: build.status,
    signed: build.signed,
    download_url: build.downloadUrl || '',
    sha256: build.sha256 || '',
  });
  return build;
}

export async function getWebhooks(): Promise<WebhookConfig[]> {
  return readDiskStore().webhooks;
}

export async function saveWebhook(config: WebhookConfig): Promise<WebhookConfig> {
  const store = readDiskStore();
  const idx = store.webhooks.findIndex((w) => w.projectId === config.projectId);
  if (idx >= 0) {
    store.webhooks[idx] = config;
  } else {
    store.webhooks.push(config);
  }
  const projIdx = store.projects.findIndex((p) => p.id === config.projectId);
  if (projIdx >= 0) {
    store.projects[projIdx].webhookUrl = config.endpointUrl;
    store.projects[projIdx].webhookEnabled = config.enabled;
  }
  writeDiskStore(store);
  void syncRecordToPocketBase('tug777_webhooks', {
    project_id: config.projectId,
    enabled: config.enabled,
    endpoint_url: config.endpointUrl,
    event: config.event,
  });
  return config;
}

export async function triggerProjectWebhook(projectId: string, build: BuildRecord): Promise<void> {
  const store = readDiskStore();
  const hook = store.webhooks.find((w) => w.projectId === projectId && w.enabled && w.endpointUrl);
  if (!hook) return;

  try {
    const parsed = new URL(hook.endpointUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const resp = await fetch(parsed.toString(), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-TUG777-Event': hook.event,
      },
      body: JSON.stringify({
        brand: 'TUG777',
        event: hook.event,
        buildId: build.id,
        projectId: build.projectId,
        projectName: build.projectName,
        version: build.version,
        target: build.target,
        signed: build.signed,
        downloadUrl: build.downloadUrl,
        sha256: build.sha256,
        timestamp: new Date().toISOString(),
      }),
      signal: controller.signal,
    });
    clearTimeout(timer);
    hook.lastTriggeredAt = new Date().toISOString();
    hook.lastStatus = resp.status;
    writeDiskStore(store);
  } catch {
    hook.lastTriggeredAt = new Date().toISOString();
    hook.lastStatus = 0;
    writeDiskStore(store);
  }
}

import fs from 'node:fs';
import path from 'node:path';
import express, { Request, Response } from 'express';
import QRCode from 'qrcode';
import {
  getSanitizedEnvStatus,
  loadPersistentEnv,
  resolveArtifactsDir,
  saveEnvConfig,
  EnvKey,
  ALLOWED_ENV_KEYS,
} from './server/envManager';
import {
  logBus,
  probeTopology,
  resolveSafeFileInsideProject,
  runCommandStreamed,
} from './server/execEngine';
import {
  getBuildById,
  getProjectById,
  getWebhooks,
  listBuilds,
  listProjects,
  saveWebhook,
} from './server/pocketbaseClient';
import { aiRouter } from './server/aiRouter';
import {
  cloneGithubRepoToWorkspace,
  createScratchProject,
  runProjectBuild,
} from './server/buildPipeline';

loadPersistentEnv();

const app = express();
app.use(express.json({ limit: '4mb' }));

// Static public assets (serves public/tug777-banner.jpg directly)
const publicDir = path.resolve(process.cwd(), 'public');
if (fs.existsSync(publicDir)) {
  app.use(express.static(publicDir));
}

// 1. Mount /v1/ai Router
app.use('/v1/ai', aiRouter);

// 2. Real-time SSE Log Stream
app.get('/api/logs/stream', (req: Request, res: Response) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const recent = logBus.getRecent(80);
  res.write(`data: ${JSON.stringify({ type: 'history', entries: recent })}\n\n`);

  const onLog = (entry: unknown) => {
    res.write(`data: ${JSON.stringify({ type: 'log', entry })}\n\n`);
  };
  logBus.on('log', onLog);

  const heartbeat = setInterval(() => {
    res.write(': keep-alive\n\n');
  }, 20000);

  req.on('close', () => {
    clearInterval(heartbeat);
    logBus.off('log', onLog);
  });
});

// 3. Topology & Persistent .env Configuration API
app.get('/api/infra/topology', async (_req: Request, res: Response) => {
  try {
    const topology = await probeTopology();
    res.json({ ok: true, topology, env: getSanitizedEnvStatus() });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

app.get('/api/infra/env', (_req: Request, res: Response) => {
  res.json({ ok: true, env: getSanitizedEnvStatus() });
});

app.post('/api/infra/env', async (req: Request, res: Response) => {
  try {
    const body = req.body as Record<string, unknown>;
    const updates: Partial<Record<EnvKey, string>> = {};
    for (const key of ALLOWED_ENV_KEYS) {
      if (key === 'GEMINI_API_KEY') continue; // Managed exclusively via server secrets
      if (typeof body[key] === 'string') {
        updates[key] = body[key] as string;
      }
    }
    const result = saveEnvConfig(updates);
    const topology = await probeTopology();
    logBus.push('system', 'success', `Configuración .env guardada en disco (600): ${result.updatedKeys.join(', ') || 'sin cambios'}`);
    res.json({ ok: true, updatedKeys: result.updatedKeys, env: getSanitizedEnvStatus(), topology });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

// Keystore generation helper (when keytool is available on Ubuntu)
app.post('/api/infra/keystore/generate', async (req: Request, res: Response) => {
  const { dname = 'CN=TUG777, OU=Platform Apps, O=TUG777, L=Miami, ST=FL, C=US' } = req.body as {
    dname?: string;
  };
  const env = getSanitizedEnvStatus();
  const ksPass = process.env.KEYSTORE_PASS?.trim();
  if (!ksPass || ksPass.length < 6) {
    res.status(400).json({
      ok: false,
      error: 'Configura y guarda primero KEYSTORE_PASS (mínimo 6 caracteres) en .env antes de generar el keystore.',
    });
    return;
  }

  const topology = await probeTopology();
  if (!topology.androidEngine.keytoolPath) {
    res.status(400).json({
      ok: false,
      error: 'keytool (OpenJDK) no está instalado en este host. Ejecuta deploy/ubuntu-setup.sh en tu servidor Ubuntu.',
    });
    return;
  }

  try {
    fs.mkdirSync(path.dirname(env.KEYSTORE_PATH), { recursive: true });
    const kPass = process.env.KEY_PASS?.trim() || ksPass;
    const cmdRes = await runCommandStreamed(
      'keystore',
      'keytool',
      [
        '-genkeypair',
        '-v',
        '-keystore',
        env.KEYSTORE_PATH,
        '-alias',
        env.KEYSTORE_ALIAS || 'tug777',
        '-keyalg',
        'RSA',
        '-keysize',
        '2048',
        '-validity',
        '10000',
        '-storepass',
        ksPass,
        '-keypass',
        kPass,
        '-dname',
        dname,
      ],
      process.cwd(),
    );
    if (cmdRes.code !== 0) {
      res.status(500).json({ ok: false, error: cmdRes.stderr || 'Error generando keystore' });
      return;
    }
    const updatedTopo = await probeTopology();
    res.json({ ok: true, topology: updatedTopo });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

// 4. GitHub Real API Explorer
app.get('/api/github/repos', async (req: Request, res: Response) => {
  const env = getSanitizedEnvStatus();
  const username = String(req.query.user || env.GITHUB_DEFAULT_USER || 'tairipascacio-design')
    .replace(/[^a-zA-Z0-9-]/g, '');

  if (!username) {
    res.status(400).json({ ok: false, error: 'Usuario de GitHub inválido.' });
    return;
  }

  try {
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'TUG777-Platform-Apps',
    };
    const token = process.env.GITHUB_TOKEN?.trim();
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const ghResp = await fetch(
      `https://api.github.com/users/${encodeURIComponent(username)}/repos?sort=updated&per_page=50`,
      { headers, signal: controller.signal },
    );
    clearTimeout(timer);

    if (!ghResp.ok) {
      const text = await ghResp.text().catch(() => '');
      res.status(ghResp.status).json({
        ok: false,
        error: `GitHub API (${ghResp.status}): ${text.slice(0, 180)}`,
      });
      return;
    }

    const repos = (await ghResp.json()) as Array<{
      id: number;
      name: string;
      full_name: string;
      description: string | null;
      language: string | null;
      clone_url: string;
      html_url: string;
      updated_at: string;
      default_branch: string;
      private: boolean;
      stargazers_count: number;
    }>;

    res.json({
      ok: true,
      user: username,
      repos: repos.map((r) => ({
        id: r.id,
        name: r.name,
        fullName: r.full_name,
        description: r.description || '',
        language: r.language || 'Otro',
        cloneUrl: r.clone_url,
        htmlUrl: r.html_url,
        updatedAt: r.updated_at,
        defaultBranch: r.default_branch,
        isPrivate: r.private,
        stars: r.stargazers_count,
      })),
    });
  } catch (err) {
    res.status(502).json({ ok: false, error: `Error consultando GitHub: ${(err as Error).message}` });
  }
});

app.post('/api/github/clone', async (req: Request, res: Response) => {
  const { owner, repo, cloneUrl, language, description, platform } = req.body as {
    owner?: string;
    repo?: string;
    cloneUrl?: string;
    language?: string;
    description?: string;
    platform?: 'web' | 'android' | 'hybrid';
  };

  if (!owner || !repo || !cloneUrl) {
    res.status(400).json({ ok: false, error: 'Faltan datos del repositorio a clonar.' });
    return;
  }

  try {
    const project = await cloneGithubRepoToWorkspace({
      owner,
      repo,
      cloneUrl,
      language,
      description,
      platform,
    });
    res.json({ ok: true, project });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

// 5. Projects & Files API
app.get('/api/projects', async (_req: Request, res: Response) => {
  const projects = await listProjects();
  res.json({ ok: true, projects });
});

app.post('/api/projects', async (req: Request, res: Response) => {
  const { name, description, platform = 'hybrid', packageId, version } = req.body as {
    name?: string;
    description?: string;
    platform?: 'web' | 'android' | 'hybrid';
    packageId?: string;
    version?: string;
  };

  if (!name?.trim()) {
    res.status(400).json({ ok: false, error: 'El nombre del proyecto es obligatorio.' });
    return;
  }

  try {
    const project = await createScratchProject({
      name: name.trim(),
      description: description?.trim() || 'Aplicación generada en TUG777 Platform Apps.',
      platform,
      packageId,
      version,
    });
    res.json({ ok: true, project });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

app.get('/api/projects/:id/files', async (req: Request, res: Response) => {
  const project = await getProjectById(String(req.params.id));
  if (!project) {
    res.status(404).json({ ok: false, error: 'Proyecto no encontrado.' });
    return;
  }

  const walk = (dir: string, rel = ''): string[] => {
    if (!fs.existsSync(dir)) return [];
    const out: string[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      const full = path.join(dir, entry.name);
      const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        out.push(...walk(full, nextRel));
      } else {
        out.push(nextRel);
      }
    }
    return out;
  };

  res.json({ ok: true, files: walk(project.workspacePath) });
});

app.get('/api/projects/:id/file', async (req: Request, res: Response) => {
  const project = await getProjectById(String(req.params.id));
  const relPath = String(req.query.path || '');
  if (!project || !relPath) {
    res.status(400).json({ ok: false, error: 'Proyecto o ruta inválida.' });
    return;
  }

  try {
    const full = resolveSafeFileInsideProject(project.workspacePath, relPath);
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
      res.status(404).json({ ok: false, error: 'Archivo no encontrado.' });
      return;
    }
    const content = fs.readFileSync(full, 'utf-8');
    res.json({ ok: true, path: relPath, content });
  } catch (err) {
    res.status(403).json({ ok: false, error: (err as Error).message });
  }
});

// 6. Builds, Direct Downloads, QR & Webhooks
app.get('/api/builds', async (req: Request, res: Response) => {
  const projectId = req.query.projectId ? String(req.query.projectId) : undefined;
  const builds = await listBuilds(projectId);
  res.json({ ok: true, builds });
});

app.post('/api/builds', async (req: Request, res: Response) => {
  const { projectId, target = 'web', version } = req.body as {
    projectId?: string;
    target?: 'web' | 'apk' | 'aab';
    version?: string;
  };

  if (!projectId) {
    res.status(400).json({ ok: false, error: 'Se requiere projectId.' });
    return;
  }
  if (!['web', 'apk', 'aab'].includes(target)) {
    res.status(400).json({ ok: false, error: 'Target inválido. Usa web, apk o aab.' });
    return;
  }

  try {
    const build = await runProjectBuild({ projectId, target, version });
    res.json({ ok: true, build });
  } catch (err) {
    res.status(500).json({ ok: false, error: (err as Error).message });
  }
});

app.get('/api/builds/:id', async (req: Request, res: Response) => {
  const build = await getBuildById(String(req.params.id));
  if (!build) {
    res.status(404).json({ ok: false, error: 'Compilación no encontrada.' });
    return;
  }
  res.json({ ok: true, build });
});

app.get('/api/builds/:id/qr', async (req: Request, res: Response) => {
  const build = await getBuildById(String(req.params.id));
  if (!build || !build.downloadUrl) {
    res.status(404).json({ ok: false, error: 'Artefacto sin enlace de descarga.' });
    return;
  }
  const env = getSanitizedEnvStatus();
  const origin =
    env.PUBLIC_DOMAIN?.replace(/\/+$/, '') ||
    `${req.protocol}://${req.get('host')}`;
  const fullDownloadUrl = `${origin}${build.downloadUrl}`;
  const dataUrl = await QRCode.toDataURL(fullDownloadUrl, {
    width: 320,
    margin: 2,
    color: {
      dark: '#d4af37',
      light: '#050505',
    },
  });
  res.json({ ok: true, qrDataUrl: dataUrl, downloadUrl: fullDownloadUrl, shareUrl: `${origin}${build.shareUrl}` });
});

app.get('/downloads/:buildId/:filename', async (req: Request, res: Response) => {
  const buildId = String(req.params.buildId).replace(/[^a-zA-Z0-9_-]/g, '');
  const filename = path.basename(String(req.params.filename));
  const artifactsRoot = path.resolve(resolveArtifactsDir());
  const filePath = path.resolve(artifactsRoot, buildId, filename);
  if (!filePath.startsWith(artifactsRoot + path.sep) || !fs.existsSync(filePath)) {
    res.status(404).send('Artefacto no encontrado en TUG777.');
    return;
  }
  res.download(filePath, filename);
});

app.get('/api/webhooks', async (_req: Request, res: Response) => {
  res.json({ ok: true, webhooks: await getWebhooks() });
});

app.post('/api/webhooks', async (req: Request, res: Response) => {
  const { projectId, enabled, endpointUrl, event = 'build_completed' } = req.body as {
    projectId?: string;
    enabled?: boolean;
    endpointUrl?: string;
    event?: 'build_completed' | 'one_time_payment';
  };
  if (!projectId) {
    res.status(400).json({ ok: false, error: 'Se requiere projectId.' });
    return;
  }
  const hook = await saveWebhook({
    id: `wh_${projectId}`,
    projectId,
    enabled: Boolean(enabled),
    endpointUrl: String(endpointUrl || '').trim(),
    event,
  });
  res.json({ ok: true, webhook: hook });
});

// 7. Vite Dev Middleware / Production SPA & Public /share/:buildId OpenGraph injection
async function startServer() {
  const port = Number(process.env.PORT) || 3000;
  const isProd = process.env.NODE_ENV === 'production';

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });

    // Serve public /share/:buildId with dynamic OG title while letting React SPA render
    app.get('/share/:buildId', async (req: Request, res: Response, next) => {
      try {
        const build = await getBuildById(String(req.params.buildId));
        const rawHtml = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf-8');
        const transformed = await vite.transformIndexHtml(req.originalUrl, rawHtml);
        if (build) {
          const safeTitle = `${build.projectName} v${build.version} — TUG777`;
          res.status(200).set({ 'Content-Type': 'text/html' }).end(
            transformed.replace(/<title>.*?<\/title>/, `<title>${safeTitle}</title>`),
          );
          return;
        }
        res.status(200).set({ 'Content-Type': 'text/html' }).end(transformed);
      } catch (e) {
        next(e);
      }
    });

    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', async (req: Request, res: Response) => {
      const indexFile = path.join(distDir, 'index.html');
      if (req.path.startsWith('/share/')) {
        const buildId = req.path.replace('/share/', '').split('/')[0];
        const build = await getBuildById(buildId);
        if (build && fs.existsSync(indexFile)) {
          const html = fs.readFileSync(indexFile, 'utf-8').replace(
            /<title>.*?<\/title>/,
            `<title>${build.projectName} v${build.version} — TUG777</title>`,
          );
          res.status(200).set({ 'Content-Type': 'text/html' }).send(html);
          return;
        }
      }
      res.sendFile(indexFile);
    });
  }

  app.listen(port, '0.0.0.0', () => {
    logBus.push('system', 'success', `TUG777 Platform Apps escuchando en http://0.0.0.0:${port}`);
    console.log(`TUG777 listening on http://0.0.0.0:${port}`);
  });
}

startServer();

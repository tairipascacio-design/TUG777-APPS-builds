import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  getSanitizedEnvStatus,
  resolveArtifactsDir,
  resolveKeystorePath,
} from './envManager';
import {
  logBus,
  probeTopology,
  resolveSafeProjectDir,
  runCommandStreamed,
} from './execEngine';
import {
  BuildRecord,
  getProjectById,
  ProjectRecord,
  triggerProjectWebhook,
  upsertBuild,
  upsertProject,
} from './pocketbaseClient';
import { injectTug777Branding } from './brandInjector';
import { writeDirectoryAsZip } from './zipBuilder';

export function slugifyName(name: string): string {
  return name
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'tug777-app';
}

export function buildScratchTemplateHtml(name: string, description: string, packageId: string): string {
  const safeName = name.replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const safeDesc = description.replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<!doctype html>
<html lang="es">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${safeName} — TUG777</title>
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      min-height: 100vh;
      background: #050505;
      color: #f5f5f5;
      font-family: system-ui, -apple-system, sans-serif;
      display: grid;
      place-items: center;
      padding: 24px;
    }
    .shell {
      width: 100%;
      max-width: 720px;
      border: 1px solid rgba(212, 175, 55, 0.35);
      background: #0b0b0b;
      border-radius: 16px;
      overflow: hidden;
    }
    .banner { width: 100%; height: 220px; object-fit: cover; display: block; border-bottom: 1px solid rgba(212,175,55,0.25); }
    .body { padding: 28px; }
    h1 { font-size: 28px; margin-bottom: 10px; color: #fff3b0; }
    p { color: #b5b5b5; line-height: 1.6; margin-bottom: 18px; }
    .meta { font-family: monospace; font-size: 13px; color: #d4af37; }
  </style>
</head>
<body>
  <main class="shell">
    <img class="banner" src="/tug777-banner.jpg" alt="TUG777" />
    <div class="body">
      <h1>${safeName}</h1>
      <p>${safeDesc}</p>
      <div class="meta">Paquete: ${packageId} · Compilado en TUG777</div>
    </div>
  </main>
</body>
</html>
`;
}

export async function createScratchProject(input: {
  name: string;
  description: string;
  platform: 'web' | 'android' | 'hybrid';
  packageId?: string;
  version?: string;
}): Promise<ProjectRecord> {
  const slug = slugifyName(input.name);
  const projectDir = resolveSafeProjectDir(slug);
  fs.mkdirSync(projectDir, { recursive: true });

  const packageId = input.packageId?.trim() || `com.tug777.${slug.replace(/-/g, '')}`;
  const version = input.version?.trim() || '1.0.0';
  const id = `proj_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;

  const indexHtmlPath = path.join(projectDir, 'index.html');
  if (!fs.existsSync(indexHtmlPath)) {
    fs.writeFileSync(
      indexHtmlPath,
      buildScratchTemplateHtml(input.name, input.description, packageId),
      'utf-8',
    );
  }

  const pkgPath = path.join(projectDir, 'package.json');
  if (!fs.existsSync(pkgPath)) {
    fs.writeFileSync(
      pkgPath,
      JSON.stringify(
        {
          name: slug,
          version,
          private: true,
          description: input.description,
          scripts: {
            build: 'mkdir -p dist && cp -f index.html dist/index.html && (cp -rf public/* dist/ 2>/dev/null || true)',
          },
        },
        null,
        2,
      ),
      'utf-8',
    );
  }

  injectTug777Branding(projectDir, {
    appName: input.name,
    slug,
    packageId,
    version,
  });

  const now = new Date().toISOString();
  const project: ProjectRecord = {
    id,
    name: input.name.trim(),
    slug,
    packageId,
    platform: input.platform,
    source: 'scratch',
    description: input.description.trim(),
    workspacePath: projectDir,
    version,
    status: 'ready',
    createdAt: now,
    updatedAt: now,
  };

  await upsertProject(project);
  logBus.push(project.id, 'success', `Proyecto creado en workspace ${projectDir} con sello TUG777.`);
  return project;
}

export async function cloneGithubRepoToWorkspace(input: {
  owner: string;
  repo: string;
  cloneUrl: string;
  language?: string;
  description?: string;
  platform?: 'web' | 'android' | 'hybrid';
}): Promise<ProjectRecord> {
  const slug = slugifyName(input.repo);
  const projectDir = resolveSafeProjectDir(slug);
  const id = `proj_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const env = getSanitizedEnvStatus();

  // Enforce safe HTTPS GitHub clone URL
  const parsed = new URL(input.cloneUrl);
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'github.com') {
    throw new Error('Solo se permiten URLs HTTPS válidas de github.com');
  }

  if (fs.existsSync(path.join(projectDir, '.git'))) {
    logBus.push(id, 'info', `Actualizando repositorio existente en ${projectDir}...`);
    const pull = await runCommandStreamed(id, 'git', ['pull', '--ff-only'], projectDir);
    if (pull.code !== 0) {
      throw new Error(`Error actualizando repositorio: ${pull.stderr || pull.stdout}`);
    }
  } else {
    if (fs.existsSync(projectDir)) {
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
    const authUrl = process.env.GITHUB_TOKEN?.trim()
      ? `https://x-access-token:${process.env.GITHUB_TOKEN.trim()}@github.com${parsed.pathname}`
      : input.cloneUrl;
    logBus.push(id, 'info', `Clonando ${input.owner}/${input.repo} hacia ${projectDir}...`);
    const parent = path.dirname(projectDir);
    fs.mkdirSync(parent, { recursive: true });
    const cloneRes = await runCommandStreamed(id, 'git', ['clone', '--depth', '1', authUrl, projectDir], parent);
    if (cloneRes.code !== 0) {
      const sanitizedErr = (cloneRes.stderr || cloneRes.stdout).replace(/x-access-token:[^@]+@/g, 'x-access-token:***@');
      throw new Error(`Fallo al clonar desde GitHub: ${sanitizedErr}`);
    }
  }

  // Detect platform
  const hasAndroid = fs.existsSync(path.join(projectDir, 'android', 'gradlew'));
  const detectedPlatform: 'web' | 'android' | 'hybrid' =
    input.platform || (hasAndroid ? 'hybrid' : 'web');

  const packageId = `com.tug777.${slug.replace(/-/g, '')}`;
  const version = '1.0.0';

  injectTug777Branding(projectDir, {
    appName: input.repo,
    slug,
    packageId,
    version,
  });

  const now = new Date().toISOString();
  const project: ProjectRecord = {
    id,
    name: input.repo,
    slug,
    packageId,
    platform: detectedPlatform,
    source: 'github',
    repoUrl: `https://github.com/${input.owner}/${input.repo}`,
    language: input.language || 'TypeScript',
    description: input.description || `Repositorio clonado de ${input.owner}/${input.repo} (usuario ${env.GITHUB_DEFAULT_USER})`,
    workspacePath: projectDir,
    version,
    status: 'ready',
    createdAt: now,
    updatedAt: now,
  };

  await upsertProject(project);
  logBus.push(project.id, 'success', `Repositorio ${input.owner}/${input.repo} clonado e inyectado con TUG777.`);
  return project;
}

function sha256File(filePath: string): string {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function findCompiledBinary(dir: string, ext: '.apk' | '.aab'): string | null {
  if (!fs.existsSync(dir)) return null;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const found = findCompiledBinary(full, ext);
      if (found) return found;
    } else if (entry.isFile() && entry.name.endsWith(ext) && !entry.name.includes('unsigned')) {
      return full;
    }
  }
  // Fallback to unsigned if apksigner will sign it
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isFile() && entry.name.endsWith(ext)) return full;
  }
  return null;
}

export async function runProjectBuild(input: {
  projectId: string;
  target: 'web' | 'apk' | 'aab';
  version?: string;
}): Promise<BuildRecord> {
  const project = await getProjectById(input.projectId);
  if (!project) {
    throw new Error('Proyecto no encontrado');
  }

  const buildId = `bld_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const version = input.version?.trim() || project.version || '1.0.0';
  const env = getSanitizedEnvStatus();
  const buildLogs: string[] = [];

  const pushBuildLog = (level: 'info' | 'warn' | 'error' | 'success' | 'cmd', msg: string) => {
    buildLogs.push(`[${new Date().toISOString()}] [${level.toUpperCase()}] ${msg}`);
    logBus.push(buildId, level, msg);
  };

  const build: BuildRecord = {
    id: buildId,
    projectId: project.id,
    projectName: project.name,
    slug: project.slug,
    packageId: project.packageId,
    version,
    target: input.target,
    status: 'running',
    signed: false,
    signatureLabel: 'Verificando keystore...',
    logs: buildLogs,
    createdAt: new Date().toISOString(),
  };

  project.status = 'building';
  project.version = version;
  await upsertProject(project);
  await upsertBuild(build);

  try {
    pushBuildLog('info', `Iniciando pipeline TUG777 para ${project.name} (${input.target.toUpperCase()} v${version})...`);

    // Step 1: Mandatory TUG777 Brand Injection
    const injection = injectTug777Branding(project.workspacePath, {
      appName: project.name,
      slug: project.slug,
      packageId: project.packageId,
      version,
    });
    pushBuildLog(
      'success',
      `Inyección TUG777 completada (${injection.injectedFiles.length} archivos): ${injection.injectedFiles.join(', ')}`,
    );

    // Step 2: Run web build if package.json exists
    const pkgPath = path.join(project.workspacePath, 'package.json');
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8')) as {
        scripts?: Record<string, string>;
        dependencies?: Record<string, string>;
      };
      if (pkg.dependencies && Object.keys(pkg.dependencies).length > 0 && !fs.existsSync(path.join(project.workspacePath, 'node_modules'))) {
        pushBuildLog('info', 'Instalando dependencias npm del proyecto...');
        const installRes = await runCommandStreamed(buildId, 'npm', ['install', '--no-audit', '--no-fund'], project.workspacePath);
        if (installRes.code !== 0) {
          throw new Error('Fallo en npm install dentro del workspace');
        }
      }
      if (pkg.scripts?.build) {
        pushBuildLog('info', 'Ejecutando npm run build...');
        const buildRes = await runCommandStreamed(buildId, 'npm', ['run', 'build'], project.workspacePath);
        if (buildRes.code !== 0) {
          throw new Error('Fallo en npm run build');
        }
      }
      // Re-inject watermark into dist/ after Vite/web build
      injectTug777Branding(project.workspacePath, {
        appName: project.name,
        slug: project.slug,
        packageId: project.packageId,
        version,
      });
    }

    const artifactsDir = path.join(resolveArtifactsDir(), buildId);
    fs.mkdirSync(artifactsDir, { recursive: true });

    const topology = await probeTopology();
    const keystorePath = resolveKeystorePath();

    if (input.target === 'web') {
      const distDir = fs.existsSync(path.join(project.workspacePath, 'dist'))
        ? path.join(project.workspacePath, 'dist')
        : project.workspacePath;
      const artifactName = `${project.slug}-v${version}-tug777-web.zip`;
      const outPath = path.join(artifactsDir, artifactName);
      const zipStats = writeDirectoryAsZip(distDir, outPath);
      const hash = sha256File(outPath);

      build.status = 'completed';
      build.signed = topology.keystore.status === 'verified';
      build.signatureLabel = build.signed
        ? `Sello TUG777 + Keystore (${env.KEYSTORE_ALIAS}) verificado`
        : 'Empaquetado Web con Sello TUG777';
      build.artifactName = artifactName;
      build.artifactPath = outPath;
      build.downloadUrl = `/downloads/${buildId}/${artifactName}`;
      build.shareUrl = `/share/${buildId}`;
      build.sha256 = hash;
      build.fileSizeBytes = zipStats.size;
      build.finishedAt = new Date().toISOString();

      pushBuildLog('success', `Artefacto Web generado (${zipStats.fileCount} archivos, ${zipStats.size} bytes). SHA-256: ${hash.slice(0, 16)}...`);
    } else {
      // Android .APK or .AAB build pipeline
      const androidDir = path.join(project.workspacePath, 'android');
      const gradlewPath = path.join(androidDir, 'gradlew');
      const hasGradleWrapper = fs.existsSync(gradlewPath);
      const hasNativeEngine = topology.androidEngine.status === 'ready' && (hasGradleWrapper || Boolean(topology.androidEngine.gradlePath));

      if (!hasNativeEngine) {
        pushBuildLog(
          'warn',
          `Motor Gradle/Android SDK no detectado en este host (${topology.ubuntuHost.platform}). Ejecuta deploy/ubuntu-setup.sh o configura EXEC_MODE=ssh hacia tu servidor Ubuntu con Android SDK.`,
        );
        // Generate ready-to-compile Capacitor/Android source release zip with TUG777 branding & manifest
        const artifactName = `${project.slug}-v${version}-tug777-android-bundle.zip`;
        const outPath = path.join(artifactsDir, artifactName);
        const zipStats = writeDirectoryAsZip(project.workspacePath, outPath);
        const hash = sha256File(outPath);

        build.status = 'requires_sdk';
        build.signed = false;
        build.signatureLabel = 'Requiere Android SDK / Gradle en host Ubuntu para compilar binario firmado';
        build.artifactName = artifactName;
        build.artifactPath = outPath;
        build.downloadUrl = `/downloads/${buildId}/${artifactName}`;
        build.shareUrl = `/share/${buildId}`;
        build.sha256 = hash;
        build.fileSizeBytes = zipStats.size;
        build.finishedAt = new Date().toISOString();

        pushBuildLog(
          'info',
          `Paquete fuente listo para Gradle + TUG777 exportado: ${artifactName} (${zipStats.size} bytes).`,
        );
      } else {
        // Real Gradle compilation on Ubuntu host
        if (!hasGradleWrapper && fs.existsSync(path.join(project.workspacePath, 'capacitor.config.json'))) {
          pushBuildLog('info', 'Sincronizando Capacitor Android (npx cap sync android)...');
          await runCommandStreamed(buildId, 'npx', ['cap', 'sync', 'android'], project.workspacePath);
        }

        const gradleBin = hasGradleWrapper ? './gradlew' : 'gradle';
        const gradleTask = input.target === 'apk' ? 'assembleRelease' : 'bundleRelease';
        pushBuildLog('info', `Compilando ${input.target.toUpperCase()} con ${gradleBin} ${gradleTask}...`);
        const gradleRes = await runCommandStreamed(buildId, gradleBin, [gradleTask, '--no-daemon'], androidDir);
        if (gradleRes.code !== 0) {
          throw new Error(`Gradle ${gradleTask} falló con código ${gradleRes.code}`);
        }

        const ext = input.target === 'apk' ? '.apk' : '.aab';
        const builtFile = findCompiledBinary(path.join(androidDir, 'app', 'build', 'outputs'), ext);
        if (!builtFile) {
          throw new Error(`No se encontró artefacto ${ext} después de Gradle ${gradleTask}`);
        }

        const artifactName = `${project.slug}-v${version}-tug777-signed${ext}`;
        const outPath = path.join(artifactsDir, artifactName);
        fs.copyFileSync(builtFile, outPath);

        // Cryptographic signing with KEYSTORE_PATH from .env
        const ksPass = process.env.KEYSTORE_PASS?.trim();
        const kPass = process.env.KEY_PASS?.trim() || ksPass;
        if (fs.existsSync(keystorePath) && ksPass) {
          if (ext === '.apk' && topology.androidEngine.apksignerPath) {
            pushBuildLog('info', `Firmando APK con apksigner (alias ${env.KEYSTORE_ALIAS})...`);
            const signRes = await runCommandStreamed(
              buildId,
              'apksigner',
              [
                'sign',
                '--ks',
                keystorePath,
                '--ks-key-alias',
                env.KEYSTORE_ALIAS,
                '--ks-pass',
                `pass:${ksPass}`,
                '--key-pass',
                `pass:${kPass}`,
                outPath,
              ],
              artifactsDir,
            );
            build.signed = signRes.code === 0;
          } else {
            pushBuildLog('info', `Firmando ${ext.toUpperCase()} con jarsigner (alias ${env.KEYSTORE_ALIAS})...`);
            const signRes = await runCommandStreamed(
              buildId,
              'jarsigner',
              [
                '-keystore',
                keystorePath,
                '-storepass',
                ksPass,
                '-keypass',
                kPass || ksPass,
                outPath,
                env.KEYSTORE_ALIAS,
              ],
              artifactsDir,
            );
            build.signed = signRes.code === 0;
          }
        }

        const hash = sha256File(outPath);
        const stat = fs.statSync(outPath);
        build.status = 'completed';
        build.signatureLabel = build.signed
          ? `Firmado criptográficamente (${env.KEYSTORE_ALIAS})`
          : 'Compilado sin firma (falta keystore o contraseña en .env)';
        build.artifactName = artifactName;
        build.artifactPath = outPath;
        build.downloadUrl = `/downloads/${buildId}/${artifactName}`;
        build.shareUrl = `/share/${buildId}`;
        build.sha256 = hash;
        build.fileSizeBytes = stat.size;
        build.finishedAt = new Date().toISOString();

        pushBuildLog('success', `${ext.toUpperCase()} publicado en ${build.downloadUrl} (${stat.size} bytes).`);
      }
    }

    project.status = 'built';
    project.lastBuildId = build.id;
    project.updatedAt = new Date().toISOString();
    await upsertBuild(build);
    await upsertProject(project);
    void triggerProjectWebhook(project.id, build);
    return build;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    pushBuildLog('error', `Compilación abortada: ${message}`);
    build.status = 'failed';
    build.signatureLabel = message;
    build.finishedAt = new Date().toISOString();
    project.status = 'error';
    project.updatedAt = new Date().toISOString();
    await upsertBuild(build);
    await upsertProject(project);
    return build;
  }
}

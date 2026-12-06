import fs from 'node:fs';
import path from 'node:path';

export interface BrandInjectionMeta {
  appName: string;
  slug: string;
  packageId: string;
  version: string;
  author?: string;
}

export interface BrandInjectionResult {
  injectedFiles: string[];
  bannerCopied: boolean;
  htmlPatched: boolean;
  androidPatched: boolean;
}

export const TUG777_CORNER_WATERMARK_SNIPPET = `<!-- TUG777_MANDATORY_WATERMARK_START -->
<div id="tug777-corner-watermark" style="position:fixed;bottom:16px;right:18px;z-index:9998;pointer-events:none;background:rgba(5,5,5,0.88);border:1px solid rgba(212,175,55,0.65);border-radius:8px;padding:6px 14px;box-shadow:0 0 18px rgba(212,175,55,0.25);backdrop-filter:blur(6px);">
  <span style="font-family:'Outfit',sans-serif;font-style:italic;font-weight:900;font-size:15px;letter-spacing:0.12em;background:linear-gradient(135deg,#fff3b0 0%,#d4af37 52%,#8a6618 100%);-webkit-background-clip:text;-webkit-text-fill-color:transparent;filter:drop-shadow(0 0 8px rgba(212,175,55,0.45));">TUG777</span>
</div>
<!-- TUG777_MANDATORY_WATERMARK_END -->`;

export function injectHtmlBrandElements(
  htmlContent: string,
  meta: BrandInjectionMeta,
): { html: string; changed: boolean } {
  let updated = htmlContent;
  let changed = false;

  if (!updated.includes('TUG777_MANDATORY_WATERMARK_START')) {
    if (updated.includes('</body>')) {
      updated = updated.replace('</body>', `  ${TUG777_CORNER_WATERMARK_SNIPPET}\n</body>`);
    } else {
      updated = `${updated}\n${TUG777_CORNER_WATERMARK_SNIPPET}`;
    }
    changed = true;
  }

  if (!updated.includes('property="og:image"')) {
    const ogBlock = [
      `  <meta name="author" content="TUG777" />`,
      `  <meta property="og:title" content="${escapeHtmlAttr(meta.appName)} — TUG777" />`,
      `  <meta property="og:image" content="/tug777-banner.jpg" />`,
      `  <meta name="twitter:card" content="summary_large_image" />`,
      `  <meta name="twitter:image" content="/tug777-banner.jpg" />`,
    ].join('\n');

    if (updated.includes('</head>')) {
      updated = updated.replace('</head>', `${ogBlock}\n</head>`);
    } else {
      updated = `${ogBlock}\n${updated}`;
    }
    changed = true;
  }

  return { html: updated, changed };
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function findOfficialBannerSource(rootDir: string): string | null {
  const directBanner = path.resolve(rootDir, 'public', 'tug777-banner.jpg');
  if (fs.existsSync(directBanner)) return directBanner;

  const assetsImages = path.resolve(rootDir, 'src', 'assets', 'images');
  if (fs.existsSync(assetsImages)) {
    const files = fs.readdirSync(assetsImages).filter((f) => f.startsWith('tug777_banner') && f.endsWith('.jpg'));
    if (files.length > 0) {
      return path.resolve(assetsImages, files[0]);
    }
  }
  return null;
}

export function injectTug777Branding(
  projectDir: string,
  meta: BrandInjectionMeta,
  appRootDir: string = process.cwd(),
): BrandInjectionResult {
  const injectedFiles: string[] = [];
  let bannerCopied = false;
  let htmlPatched = false;
  let androidPatched = false;

  // 1. Write TUG777 manifest metadata
  const manifestPath = path.join(projectDir, 'tug777.manifest.json');
  const manifestPayload = {
    brand: 'TUG777',
    author: meta.author || 'TUG777',
    appName: meta.appName,
    slug: meta.slug,
    packageId: meta.packageId,
    version: meta.version,
    watermarkInjected: true,
    bannerAsset: 'tug777-banner.jpg',
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(manifestPath, JSON.stringify(manifestPayload, null, 2), 'utf-8');
  injectedFiles.push('tug777.manifest.json');

  // 2. Ensure Capacitor config carries TUG777 appId & appName if web/capacitor project
  const capConfigPath = path.join(projectDir, 'capacitor.config.json');
  if (fs.existsSync(capConfigPath)) {
    try {
      const existingCap = JSON.parse(fs.readFileSync(capConfigPath, 'utf-8')) as Record<string, unknown>;
      existingCap.appId = meta.packageId;
      existingCap.appName = meta.appName;
      fs.writeFileSync(capConfigPath, JSON.stringify(existingCap, null, 2), 'utf-8');
      injectedFiles.push('capacitor.config.json');
    } catch {
      // Leave malformed external config untouched
    }
  } else {
    const capPayload = {
      appId: meta.packageId,
      appName: meta.appName,
      webDir: fs.existsSync(path.join(projectDir, 'dist')) ? 'dist' : 'public',
      bundledWebRuntime: false,
    };
    fs.writeFileSync(capConfigPath, JSON.stringify(capPayload, null, 2), 'utf-8');
    injectedFiles.push('capacitor.config.json');
  }

  // 3. Copy official tug777-banner.jpg into project public/ and root
  const bannerSrc = findOfficialBannerSource(appRootDir);
  if (bannerSrc) {
    const targetPublicDir = path.join(projectDir, 'public');
    fs.mkdirSync(targetPublicDir, { recursive: true });
    fs.copyFileSync(bannerSrc, path.join(targetPublicDir, 'tug777-banner.jpg'));
    injectedFiles.push('public/tug777-banner.jpg');

    const targetDistDir = path.join(projectDir, 'dist');
    if (fs.existsSync(targetDistDir)) {
      fs.copyFileSync(bannerSrc, path.join(targetDistDir, 'tug777-banner.jpg'));
      injectedFiles.push('dist/tug777-banner.jpg');
    }
    bannerCopied = true;
  }

  // 4. Patch index.html (and dist/index.html if present) with corner watermark & OG tags
  for (const relHtml of ['index.html', 'public/index.html', 'dist/index.html']) {
    const fullHtml = path.join(projectDir, relHtml);
    if (fs.existsSync(fullHtml)) {
      const raw = fs.readFileSync(fullHtml, 'utf-8');
      const patched = injectHtmlBrandElements(raw, meta);
      if (patched.changed) {
        fs.writeFileSync(fullHtml, patched.html, 'utf-8');
        injectedFiles.push(relHtml);
        htmlPatched = true;
      }
    }
  }

  // 5. Patch Android native resources if android/ directory exists
  const androidResDir = path.join(projectDir, 'android', 'app', 'src', 'main', 'res');
  if (fs.existsSync(path.join(projectDir, 'android'))) {
    const drawableDir = path.join(androidResDir, 'drawable');
    fs.mkdirSync(drawableDir, { recursive: true });
    if (bannerSrc) {
      fs.copyFileSync(bannerSrc, path.join(drawableDir, 'tug777_banner.jpg'));
      injectedFiles.push('android/app/src/main/res/drawable/tug777_banner.jpg');
      androidPatched = true;
    }

    const valuesDir = path.join(androidResDir, 'values');
    fs.mkdirSync(valuesDir, { recursive: true });
    const stringsPath = path.join(valuesDir, 'tug777_brand.xml');
    const stringsXml = `<?xml version="1.0" encoding="utf-8"?>
<resources>
  <string name="tug777_brand">TUG777</string>
  <string name="tug777_package">${escapeHtmlAttr(meta.packageId)}</string>
  <string name="tug777_version">${escapeHtmlAttr(meta.version)}</string>
</resources>
`;
    fs.writeFileSync(stringsPath, stringsXml, 'utf-8');
    injectedFiles.push('android/app/src/main/res/values/tug777_brand.xml');
    androidPatched = true;
  }

  return {
    injectedFiles,
    bannerCopied,
    htmlPatched,
    androidPatched,
  };
}

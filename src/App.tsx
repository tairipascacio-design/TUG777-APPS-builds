import { useCallback, useEffect, useMemo, useState } from 'react';
import { Hammer } from 'lucide-react';
import {
  BuildRecord,
  LogEntry,
  ProjectRecord,
  SanitizedEnvStatus,
  TopologyStatus,
} from './types/tug777';
import { GoldParticlesCanvas } from './components/GoldParticlesCanvas';
import { TugBanner, TugGlobalWatermarks } from './components/TugBrandMarks';
import { SplashScreen } from './components/SplashScreen';
import { InfraTopologyStrip } from './components/InfraTopologyStrip';
import { ProjectStudio } from './components/ProjectStudio';
import { BuildAndSignConsole } from './components/BuildAndSignConsole';
import { DistributionView } from './components/DistributionView';
import { InfraConfigPanel } from './components/InfraConfigPanel';
import { PublicSharePage } from './components/PublicSharePage';

type ActiveTab = 'projects' | 'build' | 'distribution' | 'infra';

export default function App() {
  const shareMatch = useMemo(() => {
    const path = window.location.pathname;
    if (path.startsWith('/share/')) {
      return path.replace('/share/', '').split('/')[0] || null;
    }
    return null;
  }, []);

  const [showSplash, setShowSplash] = useState<boolean>(() => {
    if (shareMatch) return false;
    const params = new URLSearchParams(window.location.search);
    return params.get('autostart') !== '1';
  });

  const [activeTab, setActiveTab] = useState<ActiveTab>('projects');
  const [topology, setTopology] = useState<TopologyStatus | null>(null);
  const [topoLoading, setTopoLoading] = useState(false);
  const [envStatus, setEnvStatus] = useState<SanitizedEnvStatus | null>(null);
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [builds, setBuilds] = useState<BuildRecord[]>([]);
  const [selectedBuildId, setSelectedBuildId] = useState<string | null>(null);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [building, setBuilding] = useState(false);

  const loadTopology = useCallback(async () => {
    setTopoLoading(true);
    try {
      const resp = await fetch('/api/infra/topology');
      const data = await resp.json();
      if (data.ok) {
        setTopology(data.topology);
        setEnvStatus(data.env);
      }
    } catch {
      // Keep previous topology if probe fails transiently
    } finally {
      setTopoLoading(false);
    }
  }, []);

  const loadWorkspaceData = useCallback(async () => {
    try {
      const [projResp, bldResp] = await Promise.all([
        fetch('/api/projects'),
        fetch('/api/builds'),
      ]);
      const projData = await projResp.json();
      const bldData = await bldResp.json();
      if (projData.ok) {
        setProjects(projData.projects || []);
        setSelectedProjectId((prev) => prev || projData.projects?.[0]?.id || null);
      }
      if (bldData.ok) {
        setBuilds(bldData.builds || []);
        setSelectedBuildId((prev) => prev || bldData.builds?.[0]?.id || null);
      }
    } catch {
      // Ignore transient load error
    }
  }, []);

  useEffect(() => {
    if (shareMatch) return;
    void loadTopology();
    void loadWorkspaceData();

    const sse = new EventSource('/api/logs/stream');
    sse.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data) as {
          type: 'history' | 'log';
          entries?: LogEntry[];
          entry?: LogEntry;
        };
        if (msg.type === 'history' && Array.isArray(msg.entries)) {
          setLogs(msg.entries);
        } else if (msg.type === 'log' && msg.entry) {
          setLogs((prev) => [...prev.slice(-249), msg.entry!]);
        }
      } catch {
        // Ignore malformed SSE payload
      }
    };

    return () => {
      sse.close();
    };
  }, [shareMatch, loadTopology, loadWorkspaceData]);

  const handleProjectCreated = (project: ProjectRecord) => {
    setProjects((prev) => {
      const filtered = prev.filter((p) => p.id !== project.id);
      return [project, ...filtered];
    });
    setSelectedProjectId(project.id);
  };

  const handleTriggerBuild = async (
    projectId: string,
    target: 'web' | 'apk' | 'aab',
    version = '1.0.0',
  ) => {
    setBuilding(true);
    setActiveTab('build');
    try {
      const resp = await fetch('/api/builds', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId, target, version }),
      });
      const data = await resp.json();
      if (data.ok && data.build) {
        setBuilds((prev) => [data.build, ...prev.filter((b) => b.id !== data.build.id)]);
        setSelectedBuildId(data.build.id);
        await loadWorkspaceData();
        if (data.build.downloadUrl) {
          setActiveTab('distribution');
        }
      }
    } finally {
      setBuilding(false);
    }
  };

  if (shareMatch) {
    return <PublicSharePage buildId={shareMatch} />;
  }

  return (
    <div className="relative min-h-screen bg-black text-neutral-100">
      <GoldParticlesCanvas density={40} className="fixed inset-0 h-full w-full" />
      <TugGlobalWatermarks />

      {showSplash && <SplashScreen onComplete={() => setShowSplash(false)} />}

      {/* Official Header */}
      <header className="sticky top-0 z-30 border-b border-[#d4af37]/30 bg-black/92 backdrop-blur-md">
        <div className="relative overflow-hidden">
          <GoldParticlesCanvas density={18} className="absolute inset-0 h-full w-full opacity-75" />
          <div className="relative mx-auto flex max-w-[1360px] items-center justify-between gap-4 px-4 py-3 sm:px-6">
            {/* Brand Zone */}
            <div className="flex items-center gap-3 shrink-0">
              <div className="flex h-10 w-10 items-center justify-center rounded-lg border border-[#d4af37] bg-black font-['Outfit'] text-sm font-black italic text-[#d4af37] shadow-[0_0_18px_rgba(212,175,55,0.4)]">
                777
              </div>
              <div className="flex flex-col">
                <span className="tug777-gold-text text-xl leading-none tracking-[0.1em] whitespace-nowrap">
                  TUG777
                </span>
                <span className="mt-1 text-[10px] font-semibold tracking-[0.18em] text-[#d4af37]/85 whitespace-nowrap">
                  PLATFORM APPS • ACTIVA
                </span>
              </div>
            </div>

            {/* Navigation Tabs */}
            <nav aria-label="Navegación principal" className="hidden md:flex items-center gap-6">
              {(
                [
                  { id: 'projects', label: 'Proyectos' },
                  { id: 'build', label: 'Compilación' },
                  { id: 'distribution', label: 'Distribución' },
                  { id: 'infra', label: 'Infra y .env' },
                ] as const
              ).map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setActiveTab(item.id)}
                  className={`border-b-2 py-1 text-sm font-medium transition whitespace-nowrap shrink-0 ${
                    activeTab === item.id
                      ? 'border-[#d4af37] text-[#fff3b0]'
                      : 'border-transparent text-neutral-400 hover:text-white'
                  }`}
                >
                  {item.label}
                </button>
              ))}
            </nav>

            {/* Primary CTA */}
            <button
              type="button"
              onClick={() => {
                if (selectedProjectId) {
                  void handleTriggerBuild(selectedProjectId, 'web');
                } else {
                  setActiveTab('build');
                }
              }}
              disabled={building}
              className="tug777-gold-btn inline-flex shrink-0 items-center gap-2 rounded-lg px-4 py-2 text-xs whitespace-nowrap disabled:opacity-50"
            >
              <Hammer className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{building ? 'Compilando...' : 'Compilar App'}</span>
            </button>
          </div>

          {/* Mobile Tab Bar */}
          <div className="relative flex border-t border-neutral-900 px-4 py-2 md:hidden overflow-x-auto gap-2">
            {(
              [
                { id: 'projects', label: 'Proyectos' },
                { id: 'build', label: 'Compilación' },
                { id: 'distribution', label: 'Distribución' },
                { id: 'infra', label: 'Infra y .env' },
              ] as const
            ).map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveTab(item.id)}
                className={`rounded-md px-3 py-1.5 text-xs font-medium whitespace-nowrap shrink-0 ${
                  activeTab === item.id
                    ? 'bg-[#d4af37] text-black font-bold'
                    : 'bg-neutral-950 text-neutral-400'
                }`}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>
      </header>

      {/* Live Infrastructure Topology Strip */}
      <div className="relative z-20">
        <InfraTopologyStrip
          topology={topology}
          loading={topoLoading}
          onRefresh={() => void loadTopology()}
        />
      </div>

      {/* Main Content */}
      <main className="relative z-10 mx-auto max-w-[1360px] space-y-5 px-4 py-5 pb-24 sm:px-6">
        {/* Mandatory Hero Banner */}
        <section aria-label="Portada oficial TUG777" className="overflow-hidden rounded-xl border border-[#d4af37]/35 bg-[#050505]">
          <div className="grid grid-cols-1 items-stretch lg:grid-cols-12">
            <div className="lg:col-span-7">
              <TugBanner heightClass="h-44 sm:h-52 lg:h-full lg:max-h-[210px]" />
            </div>
            <div className="flex flex-col justify-center gap-2.5 p-5 lg:col-span-5">
              <div className="flex items-center gap-2 text-xs font-mono text-[#d4af37]">
                <span>TUG777</span>
                <span aria-hidden="true">·</span>
                <span>WEB + ANDROID (.APK / .AAB)</span>
              </div>
              <h1 className="text-2xl font-bold tracking-tight text-white sm:text-3xl text-balance">
                Creación, Compilación Firmada y Distribución Directa
              </h1>
              <p className="text-sm leading-relaxed text-neutral-400">
                Importa repositorios desde GitHub o inicia desde cero con dictado por voz, orquesta código vía{' '}
                <code className="font-mono text-xs text-[#fff3b0]">/v1/ai</code>, inyecta el sello{' '}
                <strong className="text-[#d4af37]">TUG777</strong> y publica descargas con QR.
              </p>
            </div>
          </div>
        </section>

        {activeTab === 'projects' && (
          <ProjectStudio
            defaultGithubUser={envStatus?.GITHUB_DEFAULT_USER || 'tairipascacio-design'}
            projects={projects}
            selectedProjectId={selectedProjectId}
            onSelectProject={setSelectedProjectId}
            onProjectCreated={handleProjectCreated}
            onQuickBuild={(projId, target) => void handleTriggerBuild(projId, target)}
          />
        )}

        {activeTab === 'build' && (
          <BuildAndSignConsole
            projects={projects}
            selectedProjectId={selectedProjectId}
            builds={builds}
            logs={logs}
            building={building}
            onTriggerBuild={(projId, target, ver) => void handleTriggerBuild(projId, target, ver)}
            onInspectDelivery={(buildId) => {
              setSelectedBuildId(buildId);
              setActiveTab('distribution');
            }}
          />
        )}

        {activeTab === 'distribution' && (
          <DistributionView
            builds={builds}
            selectedBuildId={selectedBuildId}
            onSelectBuild={setSelectedBuildId}
          />
        )}

        {activeTab === 'infra' && (
          <InfraConfigPanel
            env={envStatus}
            topology={topology}
            onSaved={(newEnv, newTopo) => {
              setEnvStatus(newEnv);
              setTopology(newTopo);
            }}
          />
        )}
      </main>
    </div>
  );
}

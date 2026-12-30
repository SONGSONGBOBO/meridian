import { lazy, Suspense, useEffect, useMemo } from 'react';
import { useLocation, useNavigate, useOutletContext } from 'react-router-dom';
import type { SystemInfo } from '../../lib/types';
import {
  SETTINGS_SECTIONS,
  settingsSectionsFor,
} from '../../platform/registry';
import { cn } from '../../lib/utils';
import { PageHeader } from '../../components/ui/page-header';
import { Skeleton } from '../../components/ui/skeleton';
import { AppearanceSection } from './AppearanceSection';
import { DownloadDefaultsSection } from './DownloadDefaultsSection';
import { WorkspaceSection } from './WorkspaceSection';
import { DevicesSection } from './DevicesSection';
import { ToolsSection } from './ToolsSection';
import { ClipboardSection } from './ClipboardSection';

const MediaSourcesSection = __VIDEOS__ || __LIBRARY__
  ? lazy(() =>
      import('./MediaSourcesSection').then((module) => ({
        default: module.MediaSourcesSection,
      })),
    )
  : null;
const FileIndexSection = lazy(() =>
  import('./FileIndexSection').then((module) => ({
    default: module.FileIndexSection,
  })),
);

export default function SettingsPage() {
  const system = useOutletContext<SystemInfo>();
  const location = useLocation();
  const navigate = useNavigate();
  const hash = location.hash.replace('#', '');
  const visibleSections = useMemo(
    () => settingsSectionsFor(system.localAccess === true),
    [system.localAccess],
  );
  const active = visibleSections.some((section) => section.id === hash)
    ? hash
    : visibleSections[0].id;

  const groups = useMemo(() => {
    const map = new Map<string, typeof SETTINGS_SECTIONS>();
    for (const section of visibleSections) {
      const list = map.get(section.group) ?? [];
      list.push(section);
      map.set(section.group, list);
    }
    return Array.from(map.entries()).map(([label, sections]) => ({ label, sections }));
  }, [visibleSections]);

  useEffect(() => {
    document.querySelector('main')?.scrollTo({ top: 0, behavior: 'auto' });
  }, [active]);

  return (
    <div className="space-y-5">
      <PageHeader
        title="设置与系统"
        description={<span className="hidden lg:inline">{visibleSections.map(section => section.label).join('、')}</span>}
      />
      <div className="grid grid-cols-[minmax(0,1fr)] gap-5 lg:grid-cols-[190px_minmax(0,1fr)]">
        <nav aria-label="设置分区" className="min-w-0 lg:sticky lg:top-0 lg:self-start">
          <select
            aria-label="选择设置分区"
            value={active}
            onChange={(event) => navigate({ hash: '#' + event.target.value })}
            className="h-11 w-full rounded-md border border-border bg-card px-3 text-base text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring lg:hidden"
          >
            {groups.map(group => (
              <optgroup key={group.label} label={group.label}>
                {group.sections.map(section => <option key={section.id} value={section.id}>{section.label}</option>)}
              </optgroup>
            ))}
          </select>
          <div className="hidden space-y-3 lg:block">
            {groups.map((group) => (
              <div key={group.label} className="space-y-1">
                <div className="hidden px-2.5 pb-1 text-[10px] font-medium uppercase tracking-wider text-subtle-foreground lg:block">
                  {group.label}
                </div>
                <ul className="flex gap-1 overflow-x-auto pb-1 lg:flex-col lg:overflow-visible lg:pb-0">
                  {group.sections.map((section) => {
                    const Icon = section.icon;
                    const isActive = active === section.id;
                    return (
                      <li key={section.id} className="shrink-0">
                        <a
                          href={`#${section.id}`}
                          aria-current={isActive ? 'true' : undefined}
                          title={section.description}
                          onClick={(event) => {
                            event.preventDefault();
                            navigate({ hash: `#${section.id}` }, { replace: false });
                          }}
                          className={cn(
                            'flex items-center gap-2 whitespace-nowrap rounded-md px-2.5 py-2 text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50',
                            isActive
                              ? 'bg-accent-soft font-medium text-accent'
                              : 'text-muted-foreground hover:bg-muted hover:text-foreground',
                          )}
                        >
                          <Icon size={14} aria-hidden="true" />
                          {section.label}
                        </a>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}
          </div>
        </nav>

        <div id="settings-content" className="min-w-0 space-y-5">
          {active === 'appearance' ? <AppearanceSection /> : null}
          {__DOWNLOADS__ && active === 'download-defaults' ? <DownloadDefaultsSection /> : null}
          {active === 'workspace' ? <WorkspaceSection system={system} /> : null}
          {active === 'devices' ? <DevicesSection system={system} /> : null}
          {__CLIPBOARD__ && active === 'clipboard' ? (system.permissions?.clipboard === false ? <p>当前设备没有剪贴板权限。</p> : <ClipboardSection system={system} />) : null}
          {MediaSourcesSection && system.localAccess === true && active === 'media-sources' ? (
            <Suspense fallback={<Skeleton className="h-72 w-full rounded-lg" />}>
              <MediaSourcesSection system={system} />
            </Suspense>
          ) : null}
          {system.localAccess === true && active === 'file-index' ? (
            <Suspense fallback={<Skeleton className="h-72 w-full rounded-lg" />}>
              <FileIndexSection system={system} />
            </Suspense>
          ) : null}
          {__DOWNLOADS__ && active === 'tools' ? <ToolsSection system={system} /> : null}
          <p className="text-[11px] text-muted-foreground">
            Meridian v{system.version} · {system.os} / {system.arch} · Apache-2.0
          </p>
        </div>
      </div>
    </div>
  );
}

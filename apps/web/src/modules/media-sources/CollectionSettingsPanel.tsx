import { SlidersHorizontal } from 'lucide-react';
import type { MediaSourceConfig } from '../../lib/types';
import { cn } from '../../lib/utils';
import { StatusPill } from '../../components/ui/status-pill';
import { Switch } from '../../components/ui/switch';
import {
  MEDIA_SCOPE_OPTIONS,
  mediaScopeChoice,
  type MediaScopeChoice,
} from './model';
import { PanelSection } from './PanelSection';

const modeButtonClass = (selected: boolean) =>
  cn(
    'min-h-10 rounded-md border px-2 py-2 text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50 sm:min-h-8',
    selected
      ? 'border-accent/40 bg-accent-soft text-accent'
      : 'border-border bg-card text-muted-foreground hover:bg-muted hover:text-foreground',
  );

export function CollectionSettingsPanel({
  draft,
  locked,
  watching,
  onPatch,
  onScopeChange,
}: {
  draft: MediaSourceConfig;
  locked: boolean;
  watching: boolean;
  onPatch: (patch: Partial<MediaSourceConfig>) => void;
  onScopeChange: (choice: MediaScopeChoice) => void;
}) {
  const selectedScope = mediaScopeChoice(draft);
  const scopeDescription =
    MEDIA_SCOPE_OPTIONS.find((option) => option.value === selectedScope)?.description ?? '';
  const watchDescription =
    draft.mode === 'watch'
      ? watching
        ? '服务端正在监听已保存的来源变化。'
        : '保存后由服务端监听来源变化。'
      : '仅在你明确点击扫描时更新索引。';

  return (
    <PanelSection
      title="收录与更新"
      icon={<SlidersHorizontal size={15} aria-hidden="true" />}
    >
      <div className="space-y-4 p-3">
        <div className="space-y-2">
          <div className="text-sm font-medium text-foreground">收录范围</div>
          <div
            role="radiogroup"
            aria-label="收录范围"
            className="grid grid-cols-3 gap-1.5"
          >
            {MEDIA_SCOPE_OPTIONS.map((option) => {
              const selected = selectedScope === option.value;
              return (
                <button
                  key={option.value}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  disabled={locked}
                  onClick={() => onScopeChange(option.value)}
                  className={modeButtonClass(selected)}
                >
                  {option.label}
                </button>
              );
            })}
          </div>
          <p className="text-xs leading-relaxed text-muted-foreground">{scopeDescription}</p>
          <div className="flex items-center justify-between gap-3 rounded-md bg-muted/30 px-3 py-2">
            <label htmlFor="media-source-recursive" className="min-w-0 cursor-pointer">
              <span className="block text-sm font-medium text-foreground">包含子目录</span>
              <span className="mt-0.5 block text-xs text-muted-foreground">
                关闭后只处理来源目录的第一层文件。
              </span>
            </label>
            <Switch
              id="media-source-recursive"
              checked={draft.recursive}
              disabled={locked}
              onCheckedChange={(checked) => onPatch({ recursive: checked })}
            />
          </div>
        </div>

        <div className="h-px bg-border" />

        <div className="space-y-2">
          <div className="flex min-h-6 items-center justify-between gap-2">
            <div className="text-sm font-medium text-foreground">更新方式</div>
            {watching ? (
              <StatusPill tone="success" dot className="text-xs">正在监听</StatusPill>
            ) : null}
          </div>
          <div
            role="radiogroup"
            aria-label="更新方式"
            className="grid grid-cols-2 gap-1.5"
          >
            {([
              ['manual', '手动'],
              ['watch', '监听变化'],
            ] as const).map(([value, label]) => {
              const selected = draft.mode === value;
              return (
                <button
                  key={value}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  disabled={locked}
                  onClick={() => onPatch({ mode: value })}
                  className={modeButtonClass(selected)}
                >
                  {label}
                </button>
              );
            })}
          </div>
          <p className="text-xs leading-relaxed text-muted-foreground">{watchDescription}</p>
        </div>
      </div>
    </PanelSection>
  );
}

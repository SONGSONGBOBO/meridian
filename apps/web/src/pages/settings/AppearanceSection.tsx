import { Check, Monitor, Moon, Sun } from 'lucide-react';
import { usePreferences } from '../../lib/store';
import { useResolvedTheme } from '../../hooks/useTheme';
import type { ThemeMode } from '../../lib/types';
import { cn } from '../../lib/utils';
import { Card } from '../../components/ui/card';

const OPTIONS: { value: ThemeMode; label: string; description: string; icon: typeof Sun }[] = [
  { value: 'system', label: '跟随系统', description: '随系统外观自动切换', icon: Monitor },
  { value: 'light', label: '浅色', description: '冷灰背景与白色面板', icon: Sun },
  { value: 'dark', label: '深色', description: '低亮背景与柔和对比', icon: Moon },
];

interface Palette {
  bg: string;
  panel: string;
  card: string;
  border: string;
  line: string;
  accent: string;
}

const LIGHT_PALETTE: Palette = {
  bg: '#f6f7f9',
  panel: '#f1f3f5',
  card: '#ffffff',
  border: '#e3e6ea',
  line: '#cfd4dc',
  accent: '#2f6ea8',
};

const DARK_PALETTE: Palette = {
  bg: '#0b0c0f',
  panel: '#16191e',
  card: '#111317',
  border: '#23262d',
  line: '#3a3f49',
  accent: '#7aa7d2',
};

function MiniTheme({ palette }: { palette: Palette }) {
  return (
    <div
      className="flex h-14 w-full overflow-hidden rounded-md border"
      style={{ borderColor: palette.border, backgroundColor: palette.bg }}
      aria-hidden="true"
    >
      <div
        className="flex w-[28%] flex-col gap-1 border-r p-1.5"
        style={{ borderColor: palette.border, backgroundColor: palette.panel }}
      >
        <div className="h-1.5 w-full rounded-sm" style={{ backgroundColor: palette.accent }} />
        <div className="h-1.5 w-3/4 rounded-sm" style={{ backgroundColor: palette.line }} />
        <div className="h-1.5 w-2/3 rounded-sm" style={{ backgroundColor: palette.line }} />
      </div>
      <div className="flex flex-1 flex-col gap-1 p-1.5">
        <div className="h-1.5 w-1/2 rounded-sm" style={{ backgroundColor: palette.line }} />
        <div
          className="flex-1 rounded-sm border"
          style={{ backgroundColor: palette.card, borderColor: palette.border }}
        />
      </div>
    </div>
  );
}

function ThemePreview({ mode }: { mode: ThemeMode }) {
  if (mode === 'system') {
    return (
      <div className="grid grid-cols-2 gap-1" aria-hidden="true">
        <MiniTheme palette={LIGHT_PALETTE} />
        <MiniTheme palette={DARK_PALETTE} />
      </div>
    );
  }
  return <MiniTheme palette={mode === 'dark' ? DARK_PALETTE : LIGHT_PALETTE} />;
}

export function AppearanceSection() {
  const theme = usePreferences((state) => state.theme);
  const setTheme = usePreferences((state) => state.setTheme);
  const resolved = useResolvedTheme(theme);

  return (
    <section id="appearance" className="scroll-mt-4">
      <Card className="overflow-hidden">
        <div className="flex items-start gap-3 border-b border-border px-4 py-3">
          <span className="flex size-8 shrink-0 items-center justify-center rounded-md border border-border bg-muted text-muted-foreground">
            <Sun size={15} aria-hidden="true" />
          </span>
          <div>
            <h2 className="text-sm font-semibold text-foreground">外观</h2>
            <p className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">
              默认跟随系统，选择保存在这台设备上。当前生效：
              {resolved === 'dark' ? '深色' : '浅色'}（{theme === 'system' ? '跟随系统' : '手动'}）。
            </p>
          </div>
        </div>
        <div className="p-4">
          <div role="radiogroup" aria-label="外观主题" className="grid gap-3 sm:grid-cols-3">
            {OPTIONS.map((option) => {
              const Icon = option.icon;
              const active = theme === option.value;
              return (
                <button
                  key={option.value}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => setTheme(option.value)}
                  className={cn(
                    'flex flex-col gap-2.5 rounded-lg border p-3 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50',
                    active
                      ? 'border-accent bg-accent-soft'
                      : 'border-border bg-card hover:border-border-strong hover:bg-muted/50',
                  )}
                >
                  <ThemePreview mode={option.value} />
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 text-sm font-medium text-foreground">
                      <Icon size={14} aria-hidden="true" />
                      {option.label}
                    </span>
                    {active ? (
                      <span className="flex size-4 items-center justify-center rounded-full bg-accent text-accent-foreground">
                        <Check size={11} aria-hidden="true" />
                      </span>
                    ) : null}
                  </div>
                  <span className="text-[11px] text-muted-foreground">{option.description}</span>
                </button>
              );
            })}
          </div>
        </div>
      </Card>
    </section>
  );
}

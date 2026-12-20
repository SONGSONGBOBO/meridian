import * as DropdownMenuPrimitive from '@radix-ui/react-dropdown-menu';
import { Check, Monitor, Moon, Sun } from 'lucide-react';
import { usePreferences } from '../../lib/store';
import { useResolvedTheme } from '../../hooks/useTheme';
import type { ThemeMode } from '../../lib/types';

const OPTIONS: { value: ThemeMode; label: string; icon: typeof Sun }[] = [
  { value: 'system', label: '跟随系统', icon: Monitor },
  { value: 'light', label: '浅色', icon: Sun },
  { value: 'dark', label: '深色', icon: Moon },
];

export function ThemeMenu() {
  const theme = usePreferences((state) => state.theme);
  const setTheme = usePreferences((state) => state.setTheme);
  const resolved = useResolvedTheme(theme);
  const CurrentIcon = resolved === 'dark' ? Moon : Sun;
  const activeLabel = OPTIONS.find((option) => option.value === theme)?.label ?? '跟随系统';

  return (
    <DropdownMenuPrimitive.Root>
      <DropdownMenuPrimitive.Trigger asChild>
        <button
          type="button"
          className="inline-flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/55"
          aria-label={`外观：${activeLabel}`}
          title={`切换外观（当前：${activeLabel}）`}
        >
          <CurrentIcon size={16} aria-hidden="true" />
        </button>
      </DropdownMenuPrimitive.Trigger>
      <DropdownMenuPrimitive.Portal>
        <DropdownMenuPrimitive.Content
          align="end"
          sideOffset={6}
          collisionPadding={10}
          className="z-[70] min-w-[10rem] rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg animate-pop-in"
        >
          <DropdownMenuPrimitive.Label className="px-2 py-1.5 text-[11px] font-medium text-subtle-foreground">
            外观
          </DropdownMenuPrimitive.Label>
          {OPTIONS.map((option) => {
            const Icon = option.icon;
            const active = theme === option.value;
            return (
              <DropdownMenuPrimitive.Item
                key={option.value}
                className="relative flex cursor-default select-none items-center gap-2 rounded-sm px-2 py-1.5 text-sm text-foreground outline-none focus:bg-muted"
                onSelect={() => setTheme(option.value)}
              >
                <Icon size={15} className="text-muted-foreground" aria-hidden="true" />
                <span className="flex-1">{option.label}</span>
                {active ? (
                  <Check size={14} style={{ color: 'var(--accent)' }} aria-hidden="true" />
                ) : null}
              </DropdownMenuPrimitive.Item>
            );
          })}
        </DropdownMenuPrimitive.Content>
      </DropdownMenuPrimitive.Portal>
    </DropdownMenuPrimitive.Root>
  );
}

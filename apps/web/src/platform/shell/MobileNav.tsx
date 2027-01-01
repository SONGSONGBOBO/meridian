import { useEffect, useState } from 'react';
import { ChevronRight, Ellipsis } from 'lucide-react';
import { NavLink, useLocation } from 'react-router-dom';
import { cn } from '../../lib/utils';
import type { SystemInfo } from '../../lib/types';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '../../components/ui/dialog';
import { primaryNav, isNavActive } from '../registry';
import { mobileNavigation } from '../mobileNavigation';

export function MobileNav({
  badge,
  permissions,
  visionEnabled = false,
}: {
  badge: string | null;
  permissions: SystemInfo['permissions'];
  visionEnabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const { visible, more } = mobileNavigation(primaryNav({ visionEnabled }), permissions);
  const location = useLocation();
  const moreActive = more.some((item) => isNavActive(item, location.pathname));
  useEffect(() => setOpen(false), [location.pathname]);
  useEffect(() => {
    const desktop = window.matchMedia('(min-width: 768px) and (min-height: 501px)');
    const close = () => {
      if (desktop.matches) setOpen(false);
    };
    desktop.addEventListener('change', close);
    return () => desktop.removeEventListener('change', close);
  }, []);
  return (
    <>
      <nav
        className="fixed inset-x-0 bottom-0 z-40 grid auto-cols-fr grid-flow-col border-t border-border bg-card pb-[env(safe-area-inset-bottom)] md:hidden"
        aria-label="移动端主导航"
      >
        {visible.map((item) => {
          const Icon = item.icon;
          const active = isNavActive(item, location.pathname);
          return (
            <NavLink
              key={item.id}
              to={item.to}
              end={item.end}
              aria-current={active ? 'page' : undefined}
              className={cn(
                'relative flex flex-col items-center gap-0.5 px-1 py-2 text-[11px] transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset',
                active ? 'text-accent' : 'text-muted-foreground',
              )}
            >
              <span
                className={cn(
                  'absolute inset-x-4 top-0 h-0.5 rounded-full bg-accent transition-opacity',
                  active ? 'opacity-100' : 'opacity-0',
                )}
                aria-hidden="true"
              />
              <span className="relative">
                <Icon size={19} aria-hidden="true" />
                {item.badge === 'pending' && badge ? (
                  <span className="absolute -right-2.5 -top-1.5 min-w-4 rounded-full border border-card bg-accent px-1 text-center text-[9px] font-semibold leading-4 text-accent-foreground">
                    {badge}
                  </span>
                ) : null}
              </span>
              <span>{item.shortLabel}</span>
            </NavLink>
          );
        })}
        {more.length > 0 && (
          <button
            type="button"
            aria-haspopup="dialog"
            aria-expanded={open}
            onClick={() => setOpen(true)}
            className={cn(
              'relative flex flex-col items-center gap-0.5 px-1 py-2 text-[11px] focus-visible:ring-2 focus-visible:ring-ring/50',
              moreActive || open ? 'text-accent' : 'text-muted-foreground',
            )}
          >
            {moreActive && (
              <span className="absolute inset-x-4 top-0 h-0.5 rounded-full bg-accent" />
            )}
            <Ellipsis size={19} aria-hidden="true" />
            更多
          </button>
        )}
      </nav>
      {more.length > 0 && (
        <Dialog open={open} onOpenChange={setOpen}>
          <DialogContent size="sm" className="pb-[env(safe-area-inset-bottom)]">
            <DialogHeader>
              <DialogTitle>更多功能</DialogTitle>
              <DialogDescription className="sr-only">选择要打开的页面</DialogDescription>
            </DialogHeader>
            <DialogBody className="space-y-1 p-2">
              {more.map((item) => {
                const Icon = item.icon;
                const active = isNavActive(item, location.pathname);
                return (
                  <NavLink
                    key={item.id}
                    to={item.to}
                    onClick={() => setOpen(false)}
                    className={cn(
                      'flex min-h-14 items-center gap-3 rounded-md px-3 py-2 outline-none focus-visible:ring-2 focus-visible:ring-ring',
                      active ? 'bg-accent-soft text-accent' : 'hover:bg-muted',
                    )}
                  >
                    <Icon size={19} className="shrink-0" aria-hidden="true" />
                    <span className="min-w-0 flex-1">
                      <span className="block text-sm font-medium">{item.label}</span>
                      <span className="block truncate text-xs text-muted-foreground">
                        {item.description}
                      </span>
                    </span>
                    <ChevronRight
                      className="shrink-0 text-subtle-foreground"
                      size={16}
                      aria-hidden="true"
                    />
                  </NavLink>
                );
              })}
            </DialogBody>
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}

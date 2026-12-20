import { NavLink, useLocation } from 'react-router-dom';
import { cn } from '../../lib/utils';
import { MOBILE_NAV_ITEMS, isNavActive } from '../registry';

export function MobileNav({ badge }: { badge: string | null }) {
  const location = useLocation();
  return (
    <nav
      className="fixed inset-x-0 bottom-0 z-40 grid grid-cols-4 border-t border-border bg-card pb-[env(safe-area-inset-bottom)] md:hidden"
      aria-label="移动端主导航"
    >
      {MOBILE_NAV_ITEMS.map((item) => {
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
    </nav>
  );
}

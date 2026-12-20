import { MotionConfig } from 'motion/react';
import { Toaster } from 'sonner';
import { TooltipProvider } from '../components/ui/tooltip';

export function Providers({ children }: { children: React.ReactNode }) {
  return (
    <MotionConfig reducedMotion="user">
      <TooltipProvider delayDuration={300} skipDelayDuration={150}>
        {children}
        <Toaster
          position="top-center"
          gap={10}
          visibleToasts={4}
          toastOptions={{
            style: {
              background: 'var(--popover)',
              color: 'var(--popover-foreground)',
              border: '1px solid var(--border)',
              boxShadow: 'var(--shadow-lg)',
              borderRadius: '10px',
              fontSize: '13px',
            },
            classNames: {
              description: 'text-muted-foreground!',
            },
          }}
        />
      </TooltipProvider>
    </MotionConfig>
  );
}

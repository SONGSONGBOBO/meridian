import {
  forwardRef,
  type ComponentPropsWithoutRef,
  type ElementRef,
  type HTMLAttributes,
} from 'react';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import { X } from 'lucide-react';
import { cn } from '../../lib/utils';

export const Dialog = DialogPrimitive.Root;
export const DialogTrigger = DialogPrimitive.Trigger;
export const DialogPortal = DialogPrimitive.Portal;
export const DialogClose = DialogPrimitive.Close;

export const DialogTitle = forwardRef<
  ElementRef<typeof DialogPrimitive.Title>,
  ComponentPropsWithoutRef<typeof DialogPrimitive.Title>
>(function DialogTitle({ className, ...props }, ref) {
  return (
    <DialogPrimitive.Title
      ref={ref}
      className={cn('text-base font-semibold tracking-tight text-foreground', className)}
      {...props}
    />
  );
});

export const DialogDescription = forwardRef<
  ElementRef<typeof DialogPrimitive.Description>,
  ComponentPropsWithoutRef<typeof DialogPrimitive.Description>
>(function DialogDescription({ className, ...props }, ref) {
  return (
    <DialogPrimitive.Description
      ref={ref}
      className={cn('text-sm leading-relaxed text-muted-foreground', className)}
      {...props}
    />
  );
});

export const DialogOverlay = forwardRef<
  ElementRef<typeof DialogPrimitive.Overlay>,
  ComponentPropsWithoutRef<typeof DialogPrimitive.Overlay>
>(function DialogOverlay({ className, ...props }, ref) {
  return (
    <DialogPrimitive.Overlay
      ref={ref}
      className={cn('fixed inset-0 z-50 bg-scrim data-[state=open]:animate-overlay-in', className)}
      {...props}
    />
  );
});

export type DialogSize = 'sm' | 'md' | 'lg' | 'xl' | 'full';

const dialogSizes: Record<Exclude<DialogSize, 'full'>, string> = {
  sm: 'sm:max-w-md',
  md: 'sm:max-w-lg',
  lg: 'sm:max-w-2xl',
  xl: 'sm:max-w-4xl',
};

interface DialogContentProps extends ComponentPropsWithoutRef<typeof DialogPrimitive.Content> {
  size?: DialogSize;
  showClose?: boolean;
}

export const DialogContent = forwardRef<
  ElementRef<typeof DialogPrimitive.Content>,
  DialogContentProps
>(function DialogContent({ className, children, size = 'md', showClose = true, ...props }, ref) {
  const isFull = size === 'full';
  return (
    <DialogPortal>
      <DialogOverlay />
      <DialogPrimitive.Content
        ref={ref}
        className={cn(
          'fixed z-50 flex flex-col overflow-hidden border border-border bg-card text-card-foreground shadow-lg outline-none',
          isFull
            ? 'inset-0 h-dvh max-h-none w-full max-w-none rounded-none border-0 animate-fade-in sm:inset-3 sm:h-[calc(100dvh-1.5rem)] sm:max-h-[calc(100dvh-1.5rem)] sm:rounded-xl sm:border sm:animate-dialog-in'
            : cn(
                'inset-x-0 bottom-0 max-h-[90dvh] w-full rounded-t-xl border-x-0 border-b-0 animate-sheet-in sm:inset-x-auto sm:bottom-auto sm:left-1/2 sm:top-1/2 sm:max-h-[calc(100dvh-3rem)] sm:w-[calc(100%-2rem)] sm:-translate-x-1/2 sm:-translate-y-1/2 sm:animate-dialog-in sm:rounded-xl sm:border',
                dialogSizes[size],
              ),
          className,
        )}
        {...props}
      >
        {children}
        {showClose ? (
          <DialogPrimitive.Close
            className="absolute right-3 top-3 inline-flex size-7 items-center justify-center rounded-sm text-muted-foreground transition-colors outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/55"
            aria-label="关闭"
          >
            <X size={16} aria-hidden="true" />
          </DialogPrimitive.Close>
        ) : null}
      </DialogPrimitive.Content>
    </DialogPortal>
  );
});

export function DialogHeader({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn(
        'flex shrink-0 items-start gap-3 border-b border-border px-4 py-3.5 pr-12 sm:px-5',
        className,
      )}
      {...props}
    />
  );
}

export function DialogBody({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn('min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-5', className)}
      {...props}
    />
  );
}

export function DialogFooter({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn(
        'flex shrink-0 flex-col-reverse gap-2 border-t border-border px-4 py-3 sm:flex-row sm:justify-end sm:px-5',
        className,
      )}
      {...props}
    />
  );
}

/* --------------------------------------------------------------------------
   Sheet — responsive side drawer on desktop, bottom sheet on mobile
   -------------------------------------------------------------------------- */

export const Sheet = DialogPrimitive.Root;
export const SheetTrigger = DialogPrimitive.Trigger;
export const SheetClose = DialogPrimitive.Close;
export const SheetTitle = DialogTitle;
export const SheetDescription = DialogDescription;

export type SheetSide = 'right' | 'left' | 'bottom';

interface SheetContentProps extends ComponentPropsWithoutRef<typeof DialogPrimitive.Content> {
  side?: SheetSide;
  showClose?: boolean;
}

const sheetSides: Record<SheetSide, string> = {
  right:
    'inset-x-0 bottom-0 max-h-[88dvh] w-full rounded-t-xl border-x-0 border-b-0 animate-sheet-in sm:inset-y-0 sm:bottom-auto sm:left-auto sm:right-0 sm:h-full sm:max-h-none sm:w-[440px] sm:max-w-[92vw] sm:rounded-none sm:rounded-l-xl sm:border-y-0 sm:border-l sm:border-r-0 sm:animate-slide-in-right',
  left:
    'inset-x-0 bottom-0 max-h-[88dvh] w-full rounded-t-xl border-x-0 border-b-0 animate-sheet-in sm:inset-y-0 sm:bottom-auto sm:left-0 sm:right-auto sm:h-full sm:max-h-none sm:w-[440px] sm:max-w-[92vw] sm:rounded-none sm:rounded-r-xl sm:border-y-0 sm:border-l-0 sm:border-r sm:animate-slide-in-right',
  bottom:
    'inset-x-0 bottom-0 max-h-[88dvh] w-full rounded-t-xl border-x-0 border-b-0 animate-sheet-in sm:inset-x-0 sm:bottom-0 sm:max-h-[85dvh] sm:rounded-t-xl sm:border-x-0 sm:border-b-0 sm:animate-sheet-in',
};

export const SheetContent = forwardRef<
  ElementRef<typeof DialogPrimitive.Content>,
  SheetContentProps
>(function SheetContent({ className, children, side = 'right', showClose = true, ...props }, ref) {
  return (
    <DialogPortal>
      <DialogOverlay />
      <DialogPrimitive.Content
        ref={ref}
        className={cn(
          'fixed z-50 flex flex-col overflow-hidden border border-border bg-card text-card-foreground shadow-lg outline-none',
          sheetSides[side],
          className,
        )}
        {...props}
      >
        {children}
        {showClose ? (
          <DialogPrimitive.Close
            className="absolute right-3 top-3 inline-flex size-7 items-center justify-center rounded-sm text-muted-foreground transition-colors outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/55"
            aria-label="关闭"
          >
            <X size={16} aria-hidden="true" />
          </DialogPrimitive.Close>
        ) : null}
      </DialogPrimitive.Content>
    </DialogPortal>
  );
});

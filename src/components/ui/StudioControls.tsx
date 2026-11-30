import * as React from 'react';
import * as ScrollAreaPrimitive from '@radix-ui/react-scroll-area';
import * as SeparatorPrimitive from '@radix-ui/react-separator';
import * as SwitchPrimitive from '@radix-ui/react-switch';
import { cn } from '../../lib/utils';

export const StudioSwitch: React.FC<{
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
  'aria-label'?: string;
  className?: string;
}> = ({ checked, onCheckedChange, disabled, className, 'aria-label': ariaLabel }) => (
  <SwitchPrimitive.Root
    checked={checked}
    onCheckedChange={onCheckedChange}
    disabled={disabled}
    aria-label={ariaLabel}
    className={cn(
      'inline-flex h-4 w-7 shrink-0 cursor-pointer items-center rounded-full border border-transparent transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#4F7CFF] disabled:cursor-not-allowed disabled:opacity-40',
      checked ? 'bg-[#3B82F6]' : 'bg-[#263045]',
      className
    )}
  >
    <SwitchPrimitive.Thumb
      className={cn(
        'pointer-events-none block h-3 w-3 rounded-full bg-white transition-transform',
        checked ? 'translate-x-3.5' : 'translate-x-0.5'
      )}
    />
  </SwitchPrimitive.Root>
);

export const StudioScrollArea: React.FC<{
  className?: string;
  children: React.ReactNode;
}> = ({ className, children }) => (
  <ScrollAreaPrimitive.Root className={cn('relative overflow-hidden', className)}>
    <ScrollAreaPrimitive.Viewport className="h-full w-full rounded-[inherit]">
      {children}
    </ScrollAreaPrimitive.Viewport>
    <ScrollAreaPrimitive.Scrollbar
      orientation="vertical"
      className="flex w-2 touch-none select-none p-0.5 transition-colors"
    >
      <ScrollAreaPrimitive.Thumb className="relative flex-1 rounded-full bg-[#242D42] hover:bg-[#35425F]" />
    </ScrollAreaPrimitive.Scrollbar>
    <ScrollAreaPrimitive.Corner />
  </ScrollAreaPrimitive.Root>
);

export const StudioDivider: React.FC<{
  orientation?: 'horizontal' | 'vertical';
  className?: string;
}> = ({ orientation = 'horizontal', className }) => (
  <SeparatorPrimitive.Root
    decorative
    orientation={orientation}
    className={cn(
      'shrink-0 bg-[#1F2636]',
      orientation === 'horizontal' ? 'h-px w-full' : 'h-4 w-px',
      className
    )}
  />
);

export const StudioInput = React.forwardRef<
  HTMLInputElement,
  React.InputHTMLAttributes<HTMLInputElement>
>(({ className, ...props }, ref) => (
  <input
    ref={ref}
    className={cn(
      'flex h-8 w-full rounded-md border border-[#242B3D] bg-[#0B0E14] px-2.5 text-xs text-[#E6ECF8] placeholder:text-[#5F6C8A] focus:outline-none focus:border-[#4F7CFF] disabled:opacity-50',
      className
    )}
    {...props}
  />
));
StudioInput.displayName = 'StudioInput';

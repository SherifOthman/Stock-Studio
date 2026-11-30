import * as React from 'react';
import { Slot } from '@radix-ui/react-slot';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '../../../lib/utils';

const buttonVariants = cva(
  'inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-md text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#4F7CFF] disabled:pointer-events-none disabled:opacity-40 cursor-pointer select-none',
  {
    variants: {
      variant: {
        default: 'bg-[#3B82F6] text-white hover:bg-[#2563EB] shadow-xs',
        secondary: 'bg-[#181E2B] text-[#DCE4F5] border border-[#252D40] hover:bg-[#21293B] hover:border-[#34405B] hover:text-white',
        outline: 'border border-[#242B3D] bg-transparent text-[#C5CFE4] hover:bg-[#161B26] hover:text-white',
        ghost: 'text-[#9BA6C0] hover:bg-[#171C29] hover:text-[#F1F5FF]',
        destructive: 'bg-[#3B1820] text-[#FCA5A5] border border-[#6E2735] hover:bg-[#4F1D28] hover:text-white',
      },
      size: {
        xs: 'h-7 px-2 text-[11px]',
        sm: 'h-8 px-2.5 text-xs',
        md: 'h-9 px-3.5 text-xs',
        icon: 'h-7 w-7 p-0',
        'icon-sm': 'h-8 w-8 p-0',
      },
    },
    defaultVariants: {
      variant: 'secondary',
      size: 'sm',
    },
  }
);

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean;
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, asChild = false, type = 'button', ...props }, ref) => {
    const Comp = asChild ? Slot : 'button';
    return (
      <Comp
        type={asChild ? undefined : type}
        className={cn(buttonVariants({ variant, size, className }))}
        ref={ref}
        {...props}
      />
    );
  }
);
Button.displayName = 'Button';

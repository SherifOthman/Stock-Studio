import React, { useEffect, useRef, useState } from 'react';
import * as Tooltip from '@radix-ui/react-tooltip';
import { Check, ChevronDown, X } from 'lucide-react';

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'primary' | 'secondary' | 'ghost' | 'danger';
  size?: 'xs' | 'sm' | 'md';
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ variant = 'secondary', size = 'sm', className = '', children, ...props }, ref) => {
    const base =
      'inline-flex items-center justify-center gap-1.5 font-medium whitespace-nowrap shrink-0 rounded-md transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#4F7CFF] disabled:opacity-40 disabled:pointer-events-none cursor-pointer';

    const variants: Record<NonNullable<ButtonProps['variant']>, string> = {
      primary: 'bg-[#4F7CFF] text-white hover:bg-[#3E6BF0] active:bg-[#325CE0]',
      secondary:
        'bg-[#1A1F2E] text-[#E6ECF8] border border-[#242B3D] hover:bg-[#22293D] hover:border-[#343E59]',
      ghost: 'text-[#9BA6C0] hover:text-[#E6ECF8] hover:bg-[#1A1F2E]',
      danger:
        'bg-[#2A161D] text-[#FCA5A5] border border-[#5B2331] hover:bg-[#3B1D27] hover:text-white',
    };

    const sizes: Record<NonNullable<ButtonProps['size']>, string> = {
      xs: 'h-7 px-2 text-xs',
      sm: 'h-8 px-3 text-xs',
      md: 'h-9 px-4 text-sm',
    };

    return (
      <button
        ref={ref}
        className={`${base} ${variants[variant]} ${sizes[size]} ${className}`}
        {...props}
      >
        {children}
      </button>
    );
  }
);
Button.displayName = 'Button';

export interface InputProps extends React.InputHTMLAttributes<HTMLInputElement> {}

export const Input: React.FC<InputProps> = ({ className = '', ...props }) => (
  <input
    className={`h-8 w-full rounded-md bg-[#0E1119] border border-[#242B3D] px-2.5 text-xs text-[#E6ECF8] placeholder:text-[#5F6B85] focus:outline-none focus:border-[#4F7CFF] transition-colors ${className}`}
    {...props}
  />
);

export interface SelectOption<T extends string = string> {
  value: T;
  label: string;
  meta?: string;
}

export interface CustomSelectProps<T extends string = string> {
  value: T;
  options: Array<SelectOption<T>>;
  onChange: (value: T) => void;
  size?: 'xs' | 'sm';
  align?: 'left' | 'right';
  className?: string;
  ariaLabel?: string;
  disabled?: boolean;
}

/**
 * Clean custom dark-mode studio dropdown replacing native browser <select> menus.
 */
export function CustomSelect<T extends string = string>({
  value,
  options,
  onChange,
  size = 'sm',
  align = 'left',
  className = '',
  ariaLabel,
  disabled,
}: CustomSelectProps<T>) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  const selected = options.find((o) => o.value === value) ?? options[0];

  useEffect(() => {
    if (!open) return;
    const onOutside = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('mousedown', onOutside);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onOutside);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const heightClass = size === 'xs' ? 'h-6 px-2 text-[11px]' : 'h-8 px-2.5 text-xs';

  return (
    <div ref={rootRef} className={`relative ${className}`}>
      <button
        type="button"
        disabled={disabled}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={(e) => {
          e.stopPropagation();
          setOpen((v) => !v);
        }}
        className={`w-full ${heightClass} rounded-md bg-[#0E1119] border border-[#242B3D] hover:border-[#343E59] text-[#E6ECF8] flex items-center justify-between gap-2 whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:border-[#4F7CFF] disabled:opacity-45 cursor-pointer`}
      >
        <span className="truncate font-medium">{selected?.label ?? value}</span>
        <ChevronDown
          className={`w-3.5 h-3.5 text-[#7D89A6] shrink-0 transition-transform duration-150 ${
            open ? 'rotate-180' : ''
          }`}
        />
      </button>

      {open && (
        <div
          role="listbox"
          className={`absolute z-50 mt-1 min-w-full w-max max-w-64 rounded-lg bg-[#141824] border border-[#2A334B] shadow-[0_14px_36px_rgba(0,0,0,0.65)] py-1 max-h-60 overflow-y-auto studio-scroll ${
            align === 'right' ? 'right-0' : 'left-0'
          }`}
        >
          {options.map((opt) => {
            const isSelected = opt.value === value;
            return (
              <button
                key={opt.value}
                type="button"
                role="option"
                aria-selected={isSelected}
                onClick={(e) => {
                  e.stopPropagation();
                  onChange(opt.value);
                  setOpen(false);
                }}
                className={`w-full px-2.5 py-1.5 text-left text-xs flex items-center justify-between gap-3 transition-colors cursor-pointer whitespace-nowrap ${
                  isSelected
                    ? 'bg-[#1D2842] text-white font-medium'
                    : 'text-[#C5CFE4] hover:bg-[#1B2233] hover:text-white'
                }`}
              >
                <span className="truncate">{opt.label}</span>
                <span className="flex items-center gap-1.5 shrink-0">
                  {opt.meta && (
                    <span className="text-[10px] font-mono tabular-nums text-[#7D89A6]">
                      {opt.meta}
                    </span>
                  )}
                  {isSelected && <Check className="w-3 h-3 text-[#4F7CFF]" />}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

export interface SwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label?: string;
  disabled?: boolean;
}

export const Switch: React.FC<SwitchProps> = ({ checked, onChange, label, disabled }) => (
  <button
    type="button"
    role="switch"
    aria-checked={checked}
    disabled={disabled}
    onClick={() => onChange(!checked)}
    className="inline-flex items-center gap-2 cursor-pointer disabled:opacity-45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#4F7CFF] rounded"
  >
    <span
      className={`relative inline-flex h-4 w-7 shrink-0 items-center rounded-full transition-colors ${
        checked ? 'bg-[#4F7CFF]' : 'bg-[#242B3D]'
      }`}
    >
      <span
        className={`inline-block h-3 w-3 rounded-full bg-white transition-transform ${
          checked ? 'translate-x-3.5' : 'translate-x-0.5'
        }`}
      />
    </span>
    {label && <span className="text-xs text-[#B8C2D8] whitespace-nowrap">{label}</span>}
  </button>
);

export interface ModalProps {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  maxWidthClass?: string;
  children: React.ReactNode;
}

export const Modal: React.FC<ModalProps> = ({
  open,
  onClose,
  title,
  subtitle,
  maxWidthClass = 'max-w-xl',
  children,
}) => {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={title}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-[2px] p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className={`w-full ${maxWidthClass} rounded-xl bg-[#12151E] border border-[#242B3D] shadow-2xl overflow-hidden flex flex-col max-h-[88vh]`}
      >
        <div className="flex items-center justify-between px-5 py-3 border-b border-[#242B3D]">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-[#F1F5FF] truncate">{title}</h2>
            {subtitle && (
              <p className="text-[11px] text-[#7D89A6] font-mono tabular-nums mt-0.5 truncate">
                {subtitle}
              </p>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close dialog"
            className="h-7 w-7 rounded-md flex items-center justify-center text-[#8B97B4] hover:text-white hover:bg-[#1A1F2E] transition-colors cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="overflow-y-auto studio-scroll p-5">{children}</div>
      </div>
    </div>
  );
};

export interface ConfirmDialogProps {
  open: boolean;
  onClose: () => void;
  onConfirm: () => void;
  title: string;
  description: React.ReactNode;
  note?: React.ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  variant?: 'primary' | 'danger';
}

export const ConfirmDialog: React.FC<ConfirmDialogProps> = ({
  open,
  onClose,
  onConfirm,
  title,
  description,
  note,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  variant = 'primary',
}) => (
  <Modal open={open} onClose={onClose} title={title} maxWidthClass="max-w-md">
    <div className="flex flex-col gap-4">
      <div className="text-xs leading-relaxed text-[#C5CFE4]">{description}</div>
      {note && (
        <div className="rounded-lg bg-[#0F172A] border border-[#1E3A5F] px-3 py-2 text-[11px] leading-relaxed text-[#93C5FD]">
          {note}
        </div>
      )}
      <div className="flex items-center justify-end gap-2 pt-1">
        <Button variant="secondary" size="sm" onClick={onClose}>
          {cancelLabel}
        </Button>
        <Button
          variant={variant}
          size="sm"
          onClick={() => {
            onConfirm();
            onClose();
          }}
        >
          {confirmLabel}
        </Button>
      </div>
    </div>
  </Modal>
);

export const StudioTooltipProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <Tooltip.Provider delayDuration={180} skipDelayDuration={100}>
    {children}
  </Tooltip.Provider>
);

export interface StudioTooltipProps {
  content: React.ReactNode;
  shortcut?: string;
  side?: 'top' | 'right' | 'bottom' | 'left';
  align?: 'start' | 'center' | 'end';
  disabled?: boolean;
  children: React.ReactElement;
}

export const StudioTooltip: React.FC<StudioTooltipProps> = ({
  content,
  shortcut,
  side = 'top',
  align = 'center',
  disabled = false,
  children,
}) => {
  if (disabled || !content) return children;
  return (
    <Tooltip.Root>
      <Tooltip.Trigger asChild>{children}</Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Content
          side={side}
          align={align}
          sideOffset={6}
          collisionPadding={10}
          className="z-[120] select-none pointer-events-none rounded-md bg-[#0B0E16] border border-[#2E3854] px-2 py-1 text-[11px] font-medium text-[#E6ECF8] shadow-[0_10px_28px_rgba(0,0,0,0.68)] flex items-center gap-1.5"
        >
          <span>{content}</span>
          {shortcut && (
            <kbd className="px-1 py-px rounded bg-[#181E2E] border border-[#2D3752] font-mono text-[10px] text-[#9FB0D4] leading-tight">
              {shortcut}
            </kbd>
          )}
          <Tooltip.Arrow className="fill-[#2E3854]" width={8} height={4} />
        </Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
};


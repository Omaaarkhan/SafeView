import type { ReactNode } from 'react';

export interface SegmentOption<T extends string | number> {
  value: T;
  label: ReactNode;
  title?: string;
}

interface SegmentedProps<T extends string | number> {
  label: string;
  value: T;
  options: readonly SegmentOption<T>[];
  onChange: (value: T) => void;
  size?: 'sm' | 'md';
  testId?: string;
}

/** Instrument-style segmented control (buttons with `aria-pressed`). */
export function Segmented<T extends string | number>({ label, value, options, onChange, size = 'md', testId }: SegmentedProps<T>) {
  return (
    <div className={`segmented segmented--${size}`} role="group" aria-label={label} data-testid={testId}>
      {options.map((option) => {
        const active = option.value === value;
        return (
          <button
            key={String(option.value)}
            type="button"
            className="segmented__item"
            aria-pressed={active}
            title={option.title}
            onClick={() => {
              if (!active) onChange(option.value);
            }}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

interface ControlProps {
  label: string;
  hint?: ReactNode;
  children: ReactNode;
  className?: string;
}

/** Labelled control cell used in the control decks. */
export function Control({ label, hint, children, className }: ControlProps) {
  return (
    <div className={`control ${className ?? ''}`}>
      <div className="control__label">
        <span>{label}</span>
        {hint ? <span className="control__hint">{hint}</span> : null}
      </div>
      {children}
    </div>
  );
}

interface SwitchProps {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  icon?: ReactNode;
  testId?: string;
  disabled?: boolean;
}

export function Switch({ label, checked, onChange, icon, testId, disabled }: SwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      className="switch"
      data-testid={testId}
      disabled={disabled}
      onClick={() => onChange(!checked)}
    >
      {icon}
      <span className="switch__label">{label}</span>
      <span className="switch__track" aria-hidden="true">
        <span className="switch__thumb" />
      </span>
    </button>
  );
}

export function Chip({ tone, children, testId }: { tone: string; children: ReactNode; testId?: string }) {
  return (
    <span className={`chip chip--${tone}`} data-testid={testId}>
      <span className="chip__dot" aria-hidden="true" />
      {children}
    </span>
  );
}

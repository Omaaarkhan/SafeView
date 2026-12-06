import type { ReactNode } from 'react';

export interface SegmentOption<T extends string | number> {
  value: T;
  label: ReactNode;
}

interface SegmentedProps<T extends string | number> {
  /** Accessible name for the group. */
  label: string;
  value: T;
  options: readonly SegmentOption<T>[];
  onChange: (value: T) => void;
  testId?: string;
}

/** One-of-many choice; the current option is shown as an inverted block. */
export function Segmented<T extends string | number>({ label, value, options, onChange, testId }: SegmentedProps<T>) {
  return (
    <div className="group" role="group" aria-label={label} data-testid={testId}>
      {options.map((option) => {
        const active = option.value === value;
        return (
          <button
            key={String(option.value)}
            type="button"
            className="key"
            aria-pressed={active}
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

interface ToggleProps {
  children: ReactNode;
  pressed: boolean;
  onChange: (pressed: boolean) => void;
  testId?: string;
  disabled?: boolean;
  title?: string;
}

/** On/off key; inverted while on. */
export function Toggle({ children, pressed, onChange, testId, disabled, title }: ToggleProps) {
  return (
    <button
      type="button"
      className="key"
      aria-pressed={pressed}
      data-testid={testId}
      disabled={disabled}
      title={title}
      onClick={() => onChange(!pressed)}
    >
      {children}
    </button>
  );
}

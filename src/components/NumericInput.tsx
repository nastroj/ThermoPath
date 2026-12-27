import { useEffect, useRef, useState, type ChangeEvent, type FocusEvent, type KeyboardEvent } from 'react';

export interface NumericInputProps {
  value: number;
  onCommit: (next: number) => void;
  min?: number;
  max?: number;
  step?: number;
  decimals?: number;
  round?: boolean;
  fallbackValue?: number;
  normalize?: (value: number) => number;
  className?: string;
  id?: string;
  'aria-label'?: string;
  title?: string;
  disabled?: boolean;
  onFirstEditInFocus?: () => void;
}

function formatNumericValue(value: number, decimals?: number): string {
  if (!Number.isFinite(value)) return '';
  if (decimals !== undefined) {
    return String(Number(value.toFixed(decimals)));
  }
  return String(value);
}

function parseDraftNumber(raw: string): number | null {
  const normalized = raw.trim().replace(',', '.');
  if (normalized === '' || normalized === '-' || normalized === '.' || normalized === '-.') {
    return null;
  }
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Controlled numeric input using `type="text" inputMode="decimal"` so browsers
 * never wipe partial inputs ("-", "12.", "12,5") or fight Backspace/Delete.
 * Preserves raw typing buffer while focused and clamps/formats on blur or Enter.
 */
export function NumericInput({
  value,
  onCommit,
  min,
  max,
  step = 1,
  decimals,
  round = false,
  fallbackValue,
  normalize,
  className,
  id,
  'aria-label': ariaLabel,
  title,
  disabled,
  onFirstEditInFocus,
}: NumericInputProps) {
  const [draft, setDraft] = useState<string>(() => formatNumericValue(value, decimals));
  const isFocusedRef = useRef(false);
  const editedInFocusRef = useRef(false);
  const committedOnEnterRef = useRef(false);
  const onCommitRef = useRef(onCommit);
  onCommitRef.current = onCommit;
  const onFirstEditRef = useRef(onFirstEditInFocus);
  onFirstEditRef.current = onFirstEditInFocus;

  useEffect(() => {
    if (isFocusedRef.current) return;
    const formatted = formatNumericValue(value, decimals);
    setDraft((prev) => {
      const prevNum = parseDraftNumber(prev);
      if (prevNum !== null && Math.abs(prevNum - value) < 1e-6) {
        return prev;
      }
      return formatted;
    });
  }, [value, decimals]);

  const emitCommit = (next: number) => {
    if (!editedInFocusRef.current) {
      editedInFocusRef.current = true;
      onFirstEditRef.current?.();
    }
    onCommitRef.current(next);
  };

  const clampAndNormalize = (rawNum: number): number => {
    let next = rawNum;
    if (min !== undefined && next < min) next = min;
    if (max !== undefined && next > max) next = max;
    if (round) next = Math.round(next);
    if (normalize) next = normalize(next);
    return next;
  };

  const commitDraft = () => {
    const parsed = parseDraftNumber(draft);
    const base = parsed !== null ? parsed : fallbackValue !== undefined ? fallbackValue : value;
    const next = clampAndNormalize(base);
    setDraft(formatNumericValue(next, decimals));
    if (Math.abs(next - value) > 1e-9) {
      emitCommit(next);
    }
  };

  const handleChange = (e: ChangeEvent<HTMLInputElement>) => {
    const text = e.target.value;
    // Only allow numeric editing characters (digits, dot, comma, leading minus)
    if (text !== '' && !/^-?\d*(?:[.,]\d*)?$/.test(text)) {
      return;
    }
    setDraft(text);

    const parsed = parseDraftNumber(text);
    if (parsed === null) return;
    if (min !== undefined && parsed < min) return;
    if (max !== undefined && parsed > max) return;

    let next = round ? Math.round(parsed) : parsed;
    if (normalize) next = normalize(next);
    if (Math.abs(next - value) > 1e-9) {
      emitCommit(next);
    }
  };

  const handleFocus = (_e: FocusEvent<HTMLInputElement>) => {
    isFocusedRef.current = true;
    editedInFocusRef.current = false;
    committedOnEnterRef.current = false;
  };

  const handleBlur = (_e: FocusEvent<HTMLInputElement>) => {
    isFocusedRef.current = false;
    if (committedOnEnterRef.current) {
      committedOnEnterRef.current = false;
      editedInFocusRef.current = false;
      return;
    }
    commitDraft();
    editedInFocusRef.current = false;
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      committedOnEnterRef.current = true;
      commitDraft();
      e.currentTarget.blur();
      return;
    }
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      const base = parseDraftNumber(draft) ?? value;
      const delta = e.key === 'ArrowUp' ? step : -step;
      const stepped = Number((base + delta).toFixed(6));
      const next = clampAndNormalize(stepped);
      setDraft(formatNumericValue(next, decimals));
      if (Math.abs(next - value) > 1e-9) {
        emitCommit(next);
      }
    }
  };

  return (
    <input
      id={id}
      type="text"
      inputMode="decimal"
      value={draft}
      aria-label={ariaLabel}
      title={title}
      disabled={disabled}
      onChange={handleChange}
      onFocus={handleFocus}
      onBlur={handleBlur}
      onKeyDown={handleKeyDown}
      className={className}
    />
  );
}

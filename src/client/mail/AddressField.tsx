import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { X } from 'lucide-react';
import type { Address, Contact } from '../../shared/types';
import { parseAddressInput } from '../../shared/text';
import { addressName, isValidEmail } from './utils';

export interface AddressFieldProps {
  label: string;
  value: Address[];
  onChange: (next: Address[]) => void;
  contacts?: Contact[];
  autoFocus?: boolean;
  placeholder?: string;
  rightSlot?: ReactNode;
  inputId?: string;
  ariaLabel?: string;
}

interface Suggestion {
  name: string;
  email: string;
  hint?: string;
}

export default function AddressField({
  label,
  value,
  onChange,
  contacts = [],
  autoFocus,
  placeholder,
  rightSlot,
  inputId,
  ariaLabel,
}: AddressFieldProps) {
  const [input, setInput] = useState('');
  const [focused, setFocused] = useState(false);
  const [error, setError] = useState('');
  const [activeIndex, setActiveIndex] = useState(-1);
  const inputRef = useRef<HTMLInputElement>(null);
  const blurTimer = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (blurTimer.current) window.clearTimeout(blurTimer.current);
    };
  }, []);

  const selectedEmails = useMemo(() => new Set(value.map((a) => a.email.toLowerCase())), [value]);

  const suggestions = useMemo<Suggestion[]>(() => {
    const q = input.trim().toLowerCase();
    const out: Suggestion[] = [];
    const seen = new Set<string>();
    for (const c of contacts) {
      const email = c.email.toLowerCase();
      if (selectedEmails.has(email) || seen.has(email)) continue;
      if (q && !`${c.display_name} ${email} ${c.company || ''}`.toLowerCase().includes(q)) continue;
      seen.add(email);
      out.push({ name: c.display_name, email: c.email, hint: c.company || c.job_title || undefined });
      if (out.length >= 6) break;
    }
    if (q && isValidEmail(q) && !selectedEmails.has(q) && !seen.has(q)) {
      out.unshift({ name: parseAddressInput(input)[0]?.name || '', email: q, hint: 'Add this address' });
    }
    return out;
  }, [contacts, input, selectedEmails]);

  const showSuggestions = focused && suggestions.length > 0;

  function addAddresses(items: Address[], clearInput = true): boolean {
    const additions: Address[] = [];
    let failed = '';
    for (const item of items) {
      const email = item.email.trim().toLowerCase();
      if (!isValidEmail(email)) {
        failed = item.email || '(empty)';
        continue;
      }
      if (selectedEmails.has(email) || additions.some((a) => a.email === email)) continue;
      additions.push({ name: (item.name || '').trim().slice(0, 120), email });
    }
    if (failed) {
      setError(`“${failed}” is not a valid email address.`);
      return false;
    }
    setError('');
    if (additions.length > 0) onChange([...value, ...additions]);
    if (clearInput) {
      setInput('');
      setActiveIndex(-1);
    }
    return true;
  }

  function commitInput(raw = input): boolean {
    const text = raw.trim();
    if (!text) return true;
    const parsed = parseAddressInput(text);
    if (parsed.length === 0) {
      setError('Enter a valid email address.');
      return false;
    }
    const ok = addAddresses(parsed, true);
    return ok;
  }

  function removeAt(index: number) {
    onChange(value.filter((_, i) => i !== index));
    setError('');
    inputRef.current?.focus();
  }

  function handleChange(next: string) {
    setError('');
    setActiveIndex(-1);
    if (/[,;]$/.test(next)) {
      const ok = addAddresses(parseAddressInput(next), true);
      if (!ok) setInput(next);
      return;
    }
    setInput(next);
  }

  function handleKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'ArrowDown' && showSuggestions) {
      e.preventDefault();
      setActiveIndex((i) => (i + 1) % suggestions.length);
      return;
    }
    if (e.key === 'ArrowUp' && showSuggestions) {
      e.preventDefault();
      setActiveIndex((i) => (i <= 0 ? suggestions.length - 1 : i - 1));
      return;
    }
    if (e.key === 'Escape') {
      setActiveIndex(-1);
      setFocused(false);
      return;
    }
    if (e.key === 'Enter' || e.key === 'Tab') {
      if (showSuggestions && activeIndex >= 0 && activeIndex < suggestions.length) {
        e.preventDefault();
        const s = suggestions[activeIndex];
        addAddresses([{ name: s.name, email: s.email }]);
        return;
      }
      if (input.trim()) {
        const ok = commitInput();
        if (!ok || (e.key === 'Tab' && !ok)) e.preventDefault();
      }
      return;
    }
    if (e.key === 'Backspace' && input === '' && value.length > 0) {
      onChange(value.slice(0, -1));
    }
  }

  return (
    <div className="addr-field-wrap">
      <div className="compose-row">
        <span className="compose-row-label">{label}</span>
        <div className="addr-field" onClick={() => inputRef.current?.focus()}>
          {value.map((addr, index) => (
            <span key={`${addr.email}-${index}`} className="addr-chip" title={addr.name ? `${addr.name} <${addr.email}>` : addr.email}>
              <span className="addr-chip-text">{addressName(addr)}</span>
              <button
                type="button"
                className="addr-chip-remove"
                aria-label={`Remove ${addr.email}`}
                onMouseDown={(e) => e.preventDefault()}
                onClick={(e) => {
                  e.stopPropagation();
                  removeAt(index);
                }}
              >
                <X size={12} />
              </button>
            </span>
          ))}
          <input
            ref={inputRef}
            id={inputId}
            className="addr-input"
            type="text"
            inputMode="email"
            autoComplete="off"
            autoFocus={autoFocus}
            aria-label={ariaLabel || label}
            aria-invalid={error ? true : undefined}
            value={input}
            placeholder={value.length === 0 ? placeholder || '' : ''}
            onChange={(e) => handleChange(e.target.value)}
            onKeyDown={handleKeyDown}
            onFocus={() => {
              if (blurTimer.current) window.clearTimeout(blurTimer.current);
              setFocused(true);
            }}
            onBlur={() => {
              blurTimer.current = window.setTimeout(() => {
                setFocused(false);
                setActiveIndex(-1);
                if (input.trim()) commitInput();
              }, 120);
            }}
          />
        </div>
        {rightSlot && <div className="compose-row-right">{rightSlot}</div>}
      </div>
      {error && (
        <div className="addr-error" role="alert">
          {error}
        </div>
      )}
      {showSuggestions && (
        <div className="addr-suggest" role="listbox" aria-label={`${label} suggestions`}>
          {suggestions.map((s, i) => (
            <button
              key={s.email}
              type="button"
              role="option"
              aria-selected={i === activeIndex}
              className={`addr-suggest-item${i === activeIndex ? ' active' : ''}`}
              onMouseDown={(e) => e.preventDefault()}
              onMouseEnter={() => setActiveIndex(i)}
              onClick={() => addAddresses([{ name: s.name, email: s.email }], true)}
            >
              <span className="addr-suggest-name">{s.name || s.email}</span>
              {s.name && <span className="addr-suggest-email">{s.email}</span>}
              {s.hint && <span className="addr-suggest-hint">{s.hint}</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

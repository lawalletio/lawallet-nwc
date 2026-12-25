'use client'

import * as React from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Check } from 'lucide-react'
import { toast } from 'sonner'
import { Input } from '@/components/ui/input'
import { LightningAddressInput } from '@/components/wallet/shared/lightning-address-input'
import { Switch } from '@/components/ui/switch'
import { Spinner } from '@/components/ui/spinner'
import { InputGroup, InputGroupText } from '@/components/ui/input-group'
import { useMutation, invalidateApiPath } from '@/lib/client/hooks/use-api'
import { trackEvent } from '@/lib/analytics/gtag'
import { AnalyticsEvent } from '@/lib/analytics/events'
import { cn } from '@/lib/utils'

/**
 * Default debounce for text inputs: wait this long after the last keystroke
 * before persisting. Short enough to feel responsive, long enough to avoid
 * firing mid-word.
 */
export const SETTING_DEBOUNCE_MS = 400

export type SaveStatus = 'idle' | 'saving' | 'saved' | 'error'

/**
 * Persist a partial settings patch. Each settings element saves itself through
 * this — the API route upserts only the keys it receives, so per-field saves
 * never clobber other settings. After a successful save we invalidate the
 * `/api/settings` cache so other consumers (sidebar/topbar branding, etc.)
 * pick up the change even if the SSE bus isn't connected.
 */
export function useSettingSaver() {
  const { mutate } = useMutation<Record<string, string>>()
  return useCallback(
    async (patch: Record<string, string>) => {
      await mutate('post', '/api/settings', patch)
      invalidateApiPath('/api/settings')
      trackEvent(AnalyticsEvent.SETTINGS_UPDATED, {
        keys: Object.keys(patch).join(',')
      })
    },
    [mutate]
  )
}

/** Trailing spinner / check shown while a field is saving. */
export function SaveStatusIcon({
  status,
  className
}: {
  status: SaveStatus
  className?: string
}) {
  if (status === 'saving') {
    return (
      <Spinner
        size={16}
        aria-label="Saving"
        className={cn('text-muted-foreground', className)}
      />
    )
  }
  if (status === 'saved') {
    return (
      <Check
        aria-label="Saved"
        strokeWidth={2.5}
        className={cn('size-4 animate-pop text-success', className)}
      />
    )
  }
  return null
}

/**
 * Debounced save engine shared by the text field components. The owning
 * component holds the controlled `value`; this hook only schedules the
 * persistence. It never fires on external value changes (e.g. settings
 * hydration) — only the field's own `handleChange` schedules a save.
 */
function useDebouncedSave(
  value: string,
  {
    save,
    debounceMs = SETTING_DEBOUNCE_MS,
    isInvalid
  }: {
    save: (value: string) => Promise<void>
    debounceMs?: number
    isInvalid?: (value: string) => boolean
  }
) {
  const [status, setStatus] = useState<SaveStatus>('idle')
  // The last value sent or loaded, so typing it again sends nothing. Null after
  // a failed save: what the server holds is not known then.
  const lastSavedRef = useRef<string | null>(value)
  const lastTypedRef = useRef<string>(value)
  const valueRef = useRef(value)
  const pendingRef = useRef<string | null>(null)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Keep callbacks fresh without re-creating handlers on every render.
  const saveRef = useRef(save)
  const invalidRef = useRef(isInvalid)
  useEffect(() => {
    valueRef.current = value
    saveRef.current = save
    invalidRef.current = isInvalid
  })

  const clearTimer = () => {
    if (timerRef.current) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }

  const runSave = useCallback(async (next: string) => {
    pendingRef.current = null
    if (invalidRef.current?.(next)) return
    if (lastSavedRef.current === next) return
    // Before the answer: the previous value typed back meanwhile is a change.
    lastSavedRef.current = next
    setStatus('saving')
    try {
      await saveRef.current(next)
      setStatus('saved')
      if (savedTimerRef.current) clearTimeout(savedTimerRef.current)
      savedTimerRef.current = setTimeout(() => setStatus('idle'), 1500)
    } catch (err) {
      if (lastSavedRef.current === next) lastSavedRef.current = null
      setStatus('error')
      toast.error(err instanceof Error ? err.message : 'Failed to save setting')
    }
  }, [])

  const handleChange = useCallback(
    (next: string) => {
      // A value on screen that was not typed here came from the loaded
      // settings: it is the one stored, whatever the field held at mount.
      if (valueRef.current !== lastTypedRef.current) {
        lastSavedRef.current = valueRef.current
      }
      lastTypedRef.current = next
      pendingRef.current = next
      clearTimer()
      // Drop any lingering "saved" check while the user is editing again.
      setStatus(s => (s === 'saved' ? 'idle' : s))
      timerRef.current = setTimeout(() => {
        timerRef.current = null
        void runSave(next)
      }, debounceMs)
    },
    [debounceMs, runSave]
  )

  // Save a pending edit immediately (on blur, and when the field goes away) so
  // leaving a field never strands an unsaved value behind the debounce window.
  const flush = useCallback(() => {
    if (timerRef.current) {
      clearTimer()
      if (pendingRef.current !== null) void runSave(pendingRef.current)
    }
  }, [runSave])

  useEffect(
    () => () => {
      flush()
      if (savedTimerRef.current) clearTimeout(savedTimerRef.current)
    },
    [flush]
  )

  return { status, handleChange, flush }
}

interface SettingTextInputProps extends Omit<
  React.ComponentProps<typeof Input>,
  'onChange' | 'value'
> {
  value: string
  /** Update the owning component's local state (keeps typing responsive). */
  onValueChange: (value: string) => void
  /** Persist the value. Called debounced, and again on blur if pending. */
  save: (value: string) => Promise<void>
  /** Apply the error border. */
  invalid?: boolean
  /** When this returns true the debounced save is skipped (value left local). */
  isInvalidValue?: (value: string) => boolean
  debounceMs?: number
  /**
   * Render the shared Lightning-address field instead of a plain input, so a
   * setting that holds an address gets the same suggestions as everywhere
   * else. Selecting a suggestion goes through the same debounced save path as
   * typing, so the picked value is persisted rather than left local.
   */
  suggestLightningAddress?: boolean
}

/** A plain text input that auto-saves on a debounce with a status indicator. */
export function SettingTextInput({
  value,
  onValueChange,
  save,
  invalid,
  isInvalidValue,
  debounceMs,
  className,
  onBlur,
  suggestLightningAddress,
  ...inputProps
}: SettingTextInputProps) {
  const { status, handleChange, flush } = useDebouncedSave(value, {
    save,
    debounceMs,
    isInvalid: isInvalidValue
  })
  function applyValue(next: string) {
    onValueChange(next)
    handleChange(next)
  }
  return (
    <div className="relative">
      {suggestLightningAddress ? (
        <LightningAddressInput
          id={inputProps.id}
          name={inputProps.name}
          placeholder={inputProps.placeholder}
          disabled={inputProps.disabled}
          invalid={invalid}
          value={value}
          onChange={applyValue}
          // A picked suggestion must persist like typed text does.
          onSelect={next => {
            applyValue(next)
            flush()
          }}
          onBlur={flush}
          className={cn(status !== 'idle' && 'pr-10', className)}
        />
      ) : (
        <Input
          {...inputProps}
          value={value}
          aria-invalid={invalid || undefined}
          className={cn(status !== 'idle' && 'pr-10', className)}
          onChange={e => {
            onValueChange(e.target.value)
            handleChange(e.target.value)
          }}
          onBlur={e => {
            flush()
            onBlur?.(e)
          }}
        />
      )}
      {status !== 'idle' && (
        <SaveStatusIcon
          status={status}
          className="pointer-events-none absolute right-3.5 top-1/2 -mt-2"
        />
      )}
    </div>
  )
}

interface SettingInputGroupProps extends Omit<
  React.ComponentProps<typeof Input>,
  'onChange' | 'value' | 'prefix'
> {
  value: string
  onValueChange: (value: string) => void
  save: (value: string) => Promise<void>
  invalid?: boolean
  isInvalidValue?: (value: string) => boolean
  debounceMs?: number
  prefix?: React.ReactNode
  suffix?: React.ReactNode
  groupClassName?: string
}

/**
 * An InputGroup (with optional prefix/suffix label) that auto-saves on a
 * debounce. The status indicator sits between the input and the suffix.
 */
export function SettingInputGroup({
  value,
  onValueChange,
  save,
  invalid,
  isInvalidValue,
  debounceMs,
  prefix,
  suffix,
  groupClassName,
  className,
  onBlur,
  ...inputProps
}: SettingInputGroupProps) {
  const { status, handleChange, flush } = useDebouncedSave(value, {
    save,
    debounceMs,
    isInvalid: isInvalidValue
  })
  return (
    <InputGroup className={groupClassName}>
      {prefix != null && <InputGroupText>{prefix}</InputGroupText>}
      <Input
        {...inputProps}
        value={value}
        aria-invalid={invalid || undefined}
        onChange={e => {
          onValueChange(e.target.value)
          handleChange(e.target.value)
        }}
        onBlur={e => {
          flush()
          onBlur?.(e)
        }}
        className={className}
      />
      {status !== 'idle' && (
        <span className="flex items-center self-stretch pl-1 pr-3.5">
          <SaveStatusIcon status={status} />
        </span>
      )}
      {suffix != null && (
        <InputGroupText position="suffix">{suffix}</InputGroupText>
      )}
    </InputGroup>
  )
}

interface SettingSwitchProps extends Omit<
  React.ComponentProps<typeof Switch>,
  'checked' | 'onCheckedChange' | 'disabled'
> {
  checked: boolean
  /** Update the owning component's local state (optimistic). */
  onCheckedChange: (checked: boolean) => void
  /** Persist the toggle. Reverts the optimistic flip if it rejects. */
  save: (checked: boolean) => Promise<void>
  disabled?: boolean
}

/**
 * A switch that persists immediately on toggle. Disabled (and showing a
 * spinner) while the save is in flight; reverts on error.
 */
export function SettingSwitch({
  checked,
  onCheckedChange,
  save,
  disabled,
  ...switchProps
}: SettingSwitchProps) {
  const [saving, setSaving] = useState(false)

  async function handle(next: boolean) {
    const prev = checked
    onCheckedChange(next)
    setSaving(true)
    try {
      await save(next)
    } catch (err) {
      onCheckedChange(prev)
      toast.error(
        err instanceof Error ? err.message : 'Failed to update setting'
      )
    } finally {
      setSaving(false)
    }
  }

  return (
    <span className="inline-flex items-center gap-2">
      {saving && <Spinner size={16} className="text-muted-foreground" />}
      <Switch
        {...switchProps}
        checked={checked}
        disabled={disabled || saving}
        onCheckedChange={handle}
      />
    </span>
  )
}

/**
 * Track a save's status (saving → saved → idle, or error) for sections that
 * aren't a single field component — e.g. array-valued settings like relays /
 * blossom servers. `run` wraps the async save and surfaces failures as a toast.
 */
export function useSaveStatus() {
  const [status, setStatus] = useState<SaveStatus>('idle')
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(
    () => () => {
      if (savedTimerRef.current) clearTimeout(savedTimerRef.current)
    },
    []
  )

  const run = useCallback(async (fn: () => Promise<void>) => {
    setStatus('saving')
    try {
      await fn()
      setStatus('saved')
      if (savedTimerRef.current) clearTimeout(savedTimerRef.current)
      savedTimerRef.current = setTimeout(() => setStatus('idle'), 1500)
    } catch (err) {
      setStatus('error')
      toast.error(err instanceof Error ? err.message : 'Failed to save setting')
    }
  }, [])

  return { status, run }
}

/**
 * Debounce an arbitrary callback (used for array-valued settings like relays /
 * blossom servers, where a single field maps to a serialized list rather than
 * one key). Returns a stable debounced function. A call still waiting when the
 * owner unmounts runs then.
 */
export function useDebouncedCallback<A extends unknown[]>(
  fn: (...args: A) => void,
  delay = SETTING_DEBOUNCE_MS
) {
  const fnRef = useRef(fn)
  useEffect(() => {
    fnRef.current = fn
  })
  const pendingRef = useRef<{
    timer: ReturnType<typeof setTimeout>
    args: A
  } | null>(null)

  const run = useCallback(() => {
    const pending = pendingRef.current
    if (!pending) return
    clearTimeout(pending.timer)
    pendingRef.current = null
    fnRef.current(...pending.args)
  }, [])

  const debounced = useCallback(
    (...args: A) => {
      if (pendingRef.current) clearTimeout(pendingRef.current.timer)
      pendingRef.current = { timer: setTimeout(run, delay), args }
    },
    [run, delay]
  )

  useEffect(() => run, [run])

  return debounced
}

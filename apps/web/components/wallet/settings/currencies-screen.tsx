'use client'

import React, { useMemo, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { GripVertical, Lock, Minus, Plus, Search } from 'lucide-react'
import { Input } from '@/components/ui/input'
import { NavTabbar } from '@/components/wallet/shared/nav-tabbar'
import {
  IconDisc,
  RowText,
  SettingsGroup,
  SettingsHeader,
  SettingsHint,
  SettingsSection,
  settingsRowClass
} from '@/components/wallet/settings/settings-ui'
import {
  CURRENCY_CATALOG,
  currenciesActions,
  useActiveCurrencies,
  type Currency
} from '@/lib/client/currencies-store'
import { useLocale, useT, type Dict } from '@/lib/client/i18n'
import { cn } from '@/lib/utils'

type Labels = Dict['settings']['currenciesScreen']

/** Native currency name in the UI locale; the catalog name for SAT/BTC or unknown codes. */
function useCurrencyName() {
  const locale = useLocale()
  return useMemo(() => {
    let names: Intl.DisplayNames | null = null
    try {
      names = new Intl.DisplayNames([locale], { type: 'currency' })
    } catch {
      // older engines: fall back to the catalog names
    }
    return (c: Currency): Currency => {
      if (c.code === 'SAT' || c.code === 'BTC') return c
      const name = names?.of(c.code)
      if (!name || name === c.code) return c
      return {
        ...c,
        name: name.charAt(0).toLocaleUpperCase(locale) + name.slice(1)
      }
    }
  }, [locale])
}

export function CurrenciesScreen() {
  const router = useRouter()
  const t = useT()
  const l = t.settings.currenciesScreen
  const localize = useCurrencyName()
  const stored = useActiveCurrencies()
  const active = useMemo(() => stored.map(localize), [stored, localize])
  const [query, setQuery] = useState('')

  // Pointer-based drag state for the Active Assets list. We mirror the
  // dragged + hovered codes into refs so the synchronous pointer handlers
  // can read the latest value without waiting for React to flush — a
  // pointermove that fires the same tick as a pointerdown must already
  // see the dragged code, otherwise the early-return aborts the gesture.
  const [draggedCode, setDraggedCode] = useState<string | null>(null)
  const [hoverCode, setHoverCode] = useState<string | null>(null)
  const draggedCodeRef = useRef<string | null>(null)
  const hoverCodeRef = useRef<string | null>(null)
  // Snapshot the active list at drag-start so concurrent store updates
  // (another tab, an SSE invalidate) don't shift indices mid-gesture.
  const dragOrderRef = useRef<string[]>([])

  // Floating-preview geometry. We capture the source row's bounding box
  // once at drag-start, plus the offset between the pointer and the row's
  // top edge, so the overlay follows the pointer without snapping its
  // grab-point to the row's origin.
  const [overlayTop, setOverlayTop] = useState(0)
  const overlayPointerOffsetRef = useRef(0)
  const sourceRectRef = useRef<DOMRect | null>(null)
  const [overlayRect, setOverlayRect] = useState<DOMRect | null>(null)

  const setDragged = (code: string | null) => {
    draggedCodeRef.current = code
    setDraggedCode(code)
  }
  const setHover = (code: string | null) => {
    hoverCodeRef.current = code
    setHoverCode(code)
  }

  const startDrag = (code: string, e: React.PointerEvent<HTMLElement>) => {
    if (CURRENCY_CATALOG.find(c => c.code === code)?.locked) return
    if (active.length < 2) return
    e.preventDefault()
    dragOrderRef.current = active.map(c => c.code)

    // Cache the source row's geometry so the overlay can match its width
    // exactly and the pointer feels anchored to the same spot inside it.
    const grip = e.currentTarget
    const row = grip.closest<HTMLElement>('[data-currency-code]')
    if (row) {
      const rect = row.getBoundingClientRect()
      sourceRectRef.current = rect
      setOverlayRect(rect)
      overlayPointerOffsetRef.current = e.clientY - rect.top
      setOverlayTop(e.clientY - overlayPointerOffsetRef.current)
    }

    setDragged(code)
    setHover(code)
    try {
      grip.setPointerCapture(e.pointerId)
    } catch {
      // pointer capture isn't supported in test environments
    }
  }

  const moveDrag = (e: React.PointerEvent<HTMLElement>) => {
    if (!draggedCodeRef.current) return
    setOverlayTop(e.clientY - overlayPointerOffsetRef.current)

    const target = document.elementFromPoint(e.clientX, e.clientY)
    const row = target?.closest<HTMLElement>('[data-currency-code]')
    const next = row?.dataset.currencyCode ?? null
    if (!next) return
    // Don't snap onto the locked SAT row — it must stay anchored at the
    // top so the source-of-truth unit can't be reordered away.
    const def = CURRENCY_CATALOG.find(c => c.code === next)
    if (def?.locked) return
    if (hoverCodeRef.current !== next) setHover(next)
  }

  const endDrag = () => {
    const dragged = draggedCodeRef.current
    const hover = hoverCodeRef.current
    if (dragged && hover && dragged !== hover) {
      const order = [...dragOrderRef.current]
      const from = order.indexOf(dragged)
      const to = order.indexOf(hover)
      if (from !== -1 && to !== -1) {
        const [moved] = order.splice(from, 1)
        order.splice(to, 0, moved)
        currenciesActions.reorder(order)
      }
    }
    setDragged(null)
    setHover(null)
    setOverlayRect(null)
    sourceRectRef.current = null
  }

  // While dragging, neighbouring rows translate up or down to make room
  // for the dragged item. `rowOffset(code)` returns the translateY in
  // pixels for any row in the list — the source row itself returns 0 (its
  // slot stays put; the floating overlay represents the visual position).
  const rowHeight = sourceRectRef.current?.height ?? 64
  function rowOffset(code: string): number {
    const dragged = draggedCode
    const hover = hoverCode
    if (!dragged || !hover || dragged === hover) return 0
    const order = dragOrderRef.current
    const from = order.indexOf(dragged)
    const to = order.indexOf(hover)
    const idx = order.indexOf(code)
    if (idx === -1 || idx === from) return 0
    if (from < to && idx > from && idx <= to) return -rowHeight
    if (from > to && idx >= to && idx < from) return rowHeight
    return 0
  }

  const activeCodes = useMemo(() => new Set(active.map(c => c.code)), [active])

  const term = query.trim().toLowerCase()
  const matchesQuery = (c: Currency) => {
    if (!term) return true
    return (
      c.code.toLowerCase().includes(term) ||
      c.name.toLowerCase().includes(term) ||
      localize(c).name.toLowerCase().includes(term)
    )
  }

  // Active Assets is always shown in full — the search only narrows the
  // Available References list so the user can find a new currency to
  // add. Filtering Active Assets too would hide currencies the user has
  // already chosen from view, which is confusing.
  const filteredAvailable = useMemo(
    () =>
      CURRENCY_CATALOG.filter(c => !activeCodes.has(c.code))
        .filter(matchesQuery)
        .map(localize),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [activeCodes, term, localize]
  )

  return (
    <div className="flex flex-1 flex-col pb-36">
      <SettingsHeader title={l.title} onBack={() => router.back()} />

      <main className="stagger-in flex flex-1 flex-col gap-7 px-4 pt-4">
        <SettingsSection title={l.activeAssets}>
          <SettingsGroup>
            {active.map(currency => (
              <ActiveRow
                key={currency.code}
                currency={currency}
                onRemove={() => currenciesActions.remove(currency.code)}
                labels={l}
                isDragging={draggedCode === currency.code}
                translateY={rowOffset(currency.code)}
                onGripPointerDown={e => startDrag(currency.code, e)}
                onGripPointerMove={moveDrag}
                onGripPointerUp={endDrag}
              />
            ))}
          </SettingsGroup>
          <SettingsHint>{l.hint}</SettingsHint>
        </SettingsSection>

        <SettingsSection title={l.available}>
          <div className="relative">
            <Search className="pointer-events-none absolute left-4 top-1/2 z-10 size-4 -translate-y-1/2 text-subtle" />
            <Input
              value={query}
              onChange={e => setQuery(e.target.value)}
              placeholder={l.searchPlaceholder}
              className="pl-11"
              autoCorrect="off"
              spellCheck={false}
            />
          </div>
          {filteredAvailable.length === 0 ? (
            <div className="lw-card rounded-3xl px-4 py-10 text-center text-sm text-muted-foreground">
              {l.noMatch}
            </div>
          ) : (
            <SettingsGroup>
              {filteredAvailable.map(currency => (
                <AvailableRow
                  key={currency.code}
                  currency={currency}
                  labels={l}
                  onAdd={() => currenciesActions.add(currency.code)}
                />
              ))}
            </SettingsGroup>
          )}
        </SettingsSection>
      </main>

      <NavTabbar />

      {draggedCode && overlayRect && (
        <DraggedPreview
          code={draggedCode}
          localize={localize}
          rect={overlayRect}
          top={overlayTop}
        />
      )}
    </div>
  )
}

/** A row's two-line label: the currency's name over its code. */
function CurrencyLabel({ currency }: { currency: Currency }) {
  return (
    <RowText
      title={currency.name}
      hint={<span className="font-mono text-xs">{currency.code}</span>}
    />
  )
}

/** The 44px slot at the start of a row, holding a 28px mark. */
const LEAD_SLOT =
  'flex size-11 shrink-0 items-center justify-center rounded-full -ml-2'
const LEAD_MARK = 'flex size-7 items-center justify-center rounded-full'

function ActiveRow({
  currency,
  labels,
  onRemove,
  isDragging,
  translateY,
  onGripPointerDown,
  onGripPointerMove,
  onGripPointerUp
}: {
  currency: Currency
  labels: Labels
  onRemove: () => void
  isDragging: boolean
  translateY: number
  onGripPointerDown: (e: React.PointerEvent<HTMLElement>) => void
  onGripPointerMove: (e: React.PointerEvent<HTMLElement>) => void
  onGripPointerUp: (e: React.PointerEvent<HTMLElement>) => void
}) {
  return (
    <div
      data-currency-code={currency.code}
      style={{ transform: `translateY(${translateY}px)` }}
      className={cn(
        settingsRowClass,
        'gap-2',
        // No easing on the row being dragged: the overlay carries its motion
        // and the placeholder snaps back after the gesture without a wobble.
        isDragging
          ? 'opacity-0 transition-none'
          : 'transition-transform duration-200 ease-out'
      )}
    >
      {currency.locked ? (
        <span aria-label={labels.alwaysActive} className={LEAD_SLOT}>
          <span className={cn(LEAD_MARK, 'bg-white/8 text-subtle')}>
            <Lock className="size-3.5" />
          </span>
        </span>
      ) : (
        <button
          type="button"
          onClick={onRemove}
          aria-label={labels.remove(currency.name)}
          className={cn(
            LEAD_SLOT,
            'group transition-transform active:scale-90 active:duration-80'
          )}
        >
          <span
            className={cn(
              LEAD_MARK,
              'bg-danger/14 text-danger transition-colors group-hover:bg-danger/25'
            )}
          >
            <Minus className="size-4" />
          </span>
        </button>
      )}

      <CurrencyAvatar code={currency.code} />
      <CurrencyLabel currency={currency} />

      {currency.locked ? (
        // The locked row cannot move, so it shows no grip: only its slot.
        <span aria-hidden className="-mr-2 size-11 shrink-0" />
      ) : (
        <span
          role="button"
          aria-label={labels.reorder(currency.name)}
          onPointerDown={onGripPointerDown}
          onPointerMove={onGripPointerMove}
          onPointerUp={onGripPointerUp}
          onPointerCancel={onGripPointerUp}
          className="-mr-2 flex size-11 shrink-0 cursor-grab touch-none select-none items-center justify-center rounded-full text-subtle transition-colors hover:text-foreground active:cursor-grabbing active:bg-white/8"
        >
          <GripVertical className="size-5" />
        </span>
      )}
    </div>
  )
}

function AvailableRow({
  currency,
  labels,
  onAdd
}: {
  currency: Currency
  labels: Labels
  onAdd: () => void
}) {
  return (
    <div className={cn(settingsRowClass, 'gap-2')}>
      <button
        type="button"
        onClick={onAdd}
        aria-label={labels.add(currency.name)}
        className={cn(
          LEAD_SLOT,
          'group transition-transform active:scale-90 active:duration-80'
        )}
      >
        <span
          className={cn(
            LEAD_MARK,
            'bg-primary/16 text-tone-light transition-colors group-hover:bg-primary/30'
          )}
        >
          <Plus className="size-4" />
        </span>
      </button>

      <CurrencyAvatar code={currency.code} />
      <CurrencyLabel currency={currency} />
    </div>
  )
}

/**
 * Floating clone of the active row that the user is currently dragging.
 * Anchored in `position: fixed` and matches the source row's width, so it
 * appears to lift cleanly out of the list. Pointer events are disabled so
 * the underlying `elementFromPoint` lookup in `moveDrag` still resolves
 * the row beneath the cursor instead of the overlay itself.
 */
function DraggedPreview({
  code,
  localize,
  rect,
  top
}: {
  code: string
  localize: (c: Currency) => Currency
  rect: DOMRect
  top: number
}) {
  const found = CURRENCY_CATALOG.find(c => c.code === code)
  if (!found) return null
  const def = localize(found)
  return (
    <div
      aria-hidden
      style={{
        position: 'fixed',
        top,
        left: rect.left,
        width: rect.width,
        height: rect.height
      }}
      className="pointer-events-none z-50"
    >
      <div
        className={cn(
          settingsRowClass,
          'lw-float size-full scale-[1.02] gap-2 rounded-2xl'
        )}
      >
        <span className={LEAD_SLOT}>
          {def.locked ? (
            <span className={cn(LEAD_MARK, 'bg-white/8 text-subtle')}>
              <Lock className="size-3.5" />
            </span>
          ) : (
            <span className={cn(LEAD_MARK, 'bg-danger/14 text-danger')}>
              <Minus className="size-4" />
            </span>
          )}
        </span>

        <CurrencyAvatar code={def.code} />
        <CurrencyLabel currency={def} />

        <span className="-mr-2 flex size-11 shrink-0 items-center justify-center text-foreground">
          <GripVertical className="size-5" />
        </span>
      </div>
    </div>
  )
}

function CurrencyAvatar({ code }: { code: string }) {
  // Plain ticker disc in lieu of per-currency artwork: no binary asset to
  // ship for every currency we support.
  return (
    <IconDisc tone="neutral" className="mr-1">
      <span className="font-mono text-[11px] font-medium">
        {code.slice(0, 3)}
      </span>
    </IconDisc>
  )
}

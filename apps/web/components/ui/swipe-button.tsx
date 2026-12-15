'use client'

import * as React from 'react'
import { ChevronsRight, Loader2, Check } from 'lucide-react'

import { cn } from '@/lib/utils'

type SwipeState = 'idle' | 'swiping' | 'loading' | 'done'

interface SwipeButtonProps extends React.HTMLAttributes<HTMLDivElement> {
  label?: string
  activeLabel?: string
  loadingLabel?: string
  onConfirm?: () => void | Promise<void>
  disabled?: boolean
}

const SwipeButton = React.forwardRef<HTMLDivElement, SwipeButtonProps>(
  (
    {
      className,
      label = 'Swipe to confirm',
      activeLabel = 'Zap it',
      loadingLabel = 'Pending',
      onConfirm,
      disabled = false,
      ...props
    },
    ref
  ) => {
    const [state, setState] = React.useState<SwipeState>('idle')
    const [position, setPosition] = React.useState(0)
    const isDragging = React.useRef(false)

    const containerRef = React.useRef<HTMLDivElement>(null)
    const startXRef = React.useRef(0)
    const containerWidthRef = React.useRef(0)

    const thumbWidth = 52

    const getContainerWidth = () => {
      if (containerRef.current) {
        containerWidthRef.current = containerRef.current.offsetWidth
      }
    }

    const handleDragStart = React.useCallback(
      (clientX: number) => {
        if (disabled || state === 'loading' || state === 'done') return
        startXRef.current = clientX - position
        getContainerWidth()
        isDragging.current = true
        setState('swiping')
      },
      [disabled, state, position]
    )

    const handleDragMove = React.useCallback(
      (clientX: number) => {
        if (!isDragging.current || state !== 'swiping') return
        const delta = clientX - startXRef.current
        const maxPosition = containerWidthRef.current - thumbWidth
        const clampedPosition = Math.max(0, Math.min(delta, maxPosition))
        setPosition(clampedPosition)
      },
      [state]
    )

    const handleDragEnd = React.useCallback(async () => {
      if (!isDragging.current || state !== 'swiping') return
      isDragging.current = false

      const maxPosition = containerWidthRef.current - thumbWidth
      const threshold = maxPosition * 0.7

      if (position >= threshold) {
        setPosition(containerWidthRef.current - thumbWidth)
        setState('loading')
        try {
          await onConfirm?.()
        } finally {
          setState('done')
        }
      } else {
        setPosition(0)
        setState('idle')
      }
    }, [state, position, onConfirm])

    // Touch events
    const handleTouchStart = React.useCallback(
      (e: React.TouchEvent) => {
        handleDragStart(e.touches[0].clientX)
      },
      [handleDragStart]
    )

    const handleTouchMove = React.useCallback(
      (e: React.TouchEvent) => {
        e.preventDefault()
        handleDragMove(e.touches[0].clientX)
      },
      [handleDragMove]
    )

    const handleTouchEnd = React.useCallback(() => {
      handleDragEnd()
    }, [handleDragEnd])

    // Mouse events
    const handleMouseDown = React.useCallback(
      (e: React.MouseEvent) => {
        e.preventDefault()
        handleDragStart(e.clientX)
      },
      [handleDragStart]
    )

    React.useEffect(() => {
      const handleMouseMove = (e: MouseEvent) => {
        handleDragMove(e.clientX)
      }
      const handleMouseUp = () => {
        handleDragEnd()
      }

      if (isDragging.current || state === 'swiping') {
        window.addEventListener('mousemove', handleMouseMove)
        window.addEventListener('mouseup', handleMouseUp)
      }

      return () => {
        window.removeEventListener('mousemove', handleMouseMove)
        window.removeEventListener('mouseup', handleMouseUp)
      }
    }, [state, handleDragMove, handleDragEnd])

    const progress = containerWidthRef.current
      ? position / (containerWidthRef.current - thumbWidth)
      : 0

    const displayLabel = React.useMemo(() => {
      switch (state) {
        case 'idle':
          return label
        case 'swiping':
          return activeLabel
        case 'loading':
          return loadingLabel
        case 'done':
          return loadingLabel
        default:
          return label
      }
    }, [state, label, activeLabel, loadingLabel])

    const ThumbIcon = React.useMemo(() => {
      switch (state) {
        case 'loading':
          return <Loader2 className="size-5 animate-spin" />
        case 'done':
          return <Check className="size-5" />
        default:
          return <ChevronsRight className="size-5" />
      }
    }, [state])

    // Slide to confirm: a glass track, a thumb in the page's tone, and a wash
    // of the tone that follows it. Everything that moves moves by transform.
    return (
      <div
        ref={ref}
        className={cn(
          'lw-glass relative h-[52px] touch-none select-none overflow-hidden rounded-pill',
          disabled && 'cursor-not-allowed opacity-40',
          className
        )}
        {...props}
      >
        {/* The tone, drawn out behind the thumb */}
        <div
          className={cn(
            'absolute inset-0 bg-primary/24',
            // Released, it springs back with the thumb instead of snapping.
            state === 'swiping'
              ? 'transition-opacity duration-200'
              : 'transition-[transform,opacity] duration-300 ease-pop',
            state === 'idle' ? 'opacity-0' : 'opacity-100'
          )}
          style={{
            transform: `translateX(calc(${position + thumbWidth}px - 100%))`
          }}
        />

        {/* A sheen that invites the slide while the control waits */}
        {state === 'idle' && !disabled && (
          <div className="pointer-events-none absolute inset-0 overflow-hidden">
            <div className="absolute inset-0 animate-shimmer bg-linear-to-r from-transparent via-white/8 to-transparent" />
          </div>
        )}

        {/* Center text */}
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center pl-[52px] pr-4">
          <span
            className={cn(
              'truncate text-[15px] font-semibold transition-colors',
              state === 'swiping' ? 'text-foreground' : 'text-muted-foreground'
            )}
            style={{
              opacity: state === 'swiping' ? 1 - progress * 0.5 : 1
            }}
          >
            {displayLabel}
          </span>
        </div>

        {/* Draggable thumb */}
        <div
          ref={containerRef}
          className="absolute inset-0"
          onTouchStart={handleTouchStart}
          onTouchMove={handleTouchMove}
          onTouchEnd={handleTouchEnd}
        >
          <div
            className={cn(
              'lw-fill absolute left-0.5 top-0.5 flex h-[calc(100%-4px)] w-[48px] cursor-grab items-center justify-center rounded-full active:cursor-grabbing',
              state !== 'swiping' &&
                'transition-transform duration-300 ease-pop',
              disabled && 'cursor-not-allowed active:cursor-not-allowed'
            )}
            style={{ transform: `translateX(${position}px)` }}
            onMouseDown={handleMouseDown}
          >
            {ThumbIcon}
          </div>
        </div>
      </div>
    )
  }
)
SwipeButton.displayName = 'SwipeButton'

export { SwipeButton }
export type { SwipeButtonProps, SwipeState }

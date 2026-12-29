import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen } from '@testing-library/react'
import { Reveal, Section } from '@/components/landing/section'

type Callback = (entries: Array<{ isIntersecting: boolean }>) => void

const observers: Array<{
  callback: Callback
  observe: ReturnType<typeof vi.fn>
  disconnect: ReturnType<typeof vi.fn>
}> = []

function stubObserver() {
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      observe = vi.fn()
      disconnect = vi.fn()
      constructor(public callback: Callback) {
        observers.push(this)
      }
    }
  )
}

/** Where the block sits: `top` pixels down a 768px-tall viewport. */
function placeAt(top: number) {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    top
  } as DOMRect)
}

afterEach(() => {
  observers.length = 0
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('Reveal', () => {
  it('leaves a block that is already in view alone', () => {
    stubObserver()
    placeAt(100)
    render(<Reveal>Above the fold</Reveal>)

    expect(observers).toHaveLength(0)
    expect(screen.getByText('Above the fold')).toBeVisible()
  })

  it('watches a block below the fold and stops once it has entered the view', () => {
    stubObserver()
    placeAt(5000)
    render(<Reveal>Below the fold</Reveal>)

    expect(observers).toHaveLength(1)
    const [observer] = observers
    expect(observer.observe).toHaveBeenCalledWith(
      screen.getByText('Below the fold')
    )

    // Still off screen: keep watching.
    act(() => observer.callback([{ isIntersecting: false }]))
    expect(observer.disconnect).not.toHaveBeenCalled()

    act(() => observer.callback([{ isIntersecting: true }]))
    expect(observer.disconnect).toHaveBeenCalled()
  })

  it('renders its content in a browser without IntersectionObserver', () => {
    vi.stubGlobal('IntersectionObserver', undefined)
    placeAt(5000)
    render(<Reveal>No observer</Reveal>)

    expect(screen.getByText('No observer')).toBeVisible()
  })

  it('staggers siblings 80ms apart and no further than the fifth', () => {
    render(
      <>
        <Reveal>first</Reveal>
        <Reveal index={2}>third</Reveal>
        <Reveal index={9}>tenth</Reveal>
      </>
    )

    expect(screen.getByText('first')).toHaveStyle({ animationDelay: '0ms' })
    expect(screen.getByText('third')).toHaveStyle({ animationDelay: '160ms' })
    expect(screen.getByText('tenth')).toHaveStyle({ animationDelay: '320ms' })
  })
})

describe('Section', () => {
  it('is a named landmark carrying its eyebrow, headline, lead and content', () => {
    render(
      <Section
        aria-label="Cards"
        eyebrow="NFC"
        title="Tap to pay."
        lead="A card for every member."
      >
        <button>Manage cards</button>
      </Section>
    )

    const section = screen.getByRole('region', { name: 'Cards' })
    expect(section).toHaveTextContent('NFC')
    expect(section).toHaveTextContent('A card for every member.')
    expect(
      screen.getByRole('heading', { level: 2, name: 'Tap to pay.' })
    ).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: 'Manage cards' })
    ).toBeInTheDocument()
  })
})

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { resetPage } from '@/tests/helpers/admin-page'

vi.mock('@/components/ui/sidebar', async () =>
  (await import('@/tests/helpers/admin-page')).sidebarMock()
)

const viewport = vi.hoisted(() => ({
  below: undefined as boolean | undefined,
  width: 0
}))
vi.mock('@/components/ui/use-mobile', () => ({
  useIsBelowWidth: (width: number) => {
    viewport.width = width
    return viewport.below
  }
}))

// Each layout fetches the whole map when it mounts: mounting the wrong one
// is the cost this page exists to avoid.
const mounted = vi.hoisted(() => ({ desktop: 0, mobile: 0 }))
vi.mock('@/components/admin/connection-map/connection-map', () => ({
  ConnectionMap: () => {
    mounted.desktop++
    return <p>Desktop canvas</p>
  }
}))
vi.mock(
  '@/components/admin/connection-map/mobile/connection-map-mobile',
  () => ({
    ConnectionMapMobile: () => {
      mounted.mobile++
      return <p>Mobile tabs</p>
    }
  })
)

import ConnectionsPage from '@/app/admin/connections/page'

beforeEach(() => {
  resetPage()
  viewport.below = undefined
  mounted.desktop = 0
  mounted.mobile = 0
})

describe('/admin/connections', () => {
  it('mounts neither layout before the viewport has been measured', async () => {
    render(<ConnectionsPage />)

    expect(screen.getByText('Connection map')).toBeInTheDocument()
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(mounted).toEqual({ desktop: 0, mobile: 0 })
  })

  it('mounts only the tab view below 1024 px', async () => {
    viewport.below = true
    render(<ConnectionsPage />)

    expect(await screen.findByText('Mobile tabs')).toBeInTheDocument()
    expect(viewport.width).toBe(1024)
    expect(mounted.desktop).toBe(0)
  })

  it('mounts only the canvas from 1024 px up', async () => {
    viewport.below = false
    render(<ConnectionsPage />)

    expect(await screen.findByText('Desktop canvas')).toBeInTheDocument()
    expect(mounted.mobile).toBe(0)
  })
})

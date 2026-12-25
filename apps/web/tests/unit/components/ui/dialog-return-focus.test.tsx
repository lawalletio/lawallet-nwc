import { useState, type ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle
} from '@/components/ui/alert-dialog'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle
} from '@/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetTitle
} from '@/components/ui/sheet'

const button = (name: string) => screen.getByRole('button', { name })

/** A dialog that code opens, not a `DialogTrigger`. */
function Opened({
  open,
  onOpenChange,
  name = 'Details',
  children,
  onCloseAutoFocus
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  name?: string
  children?: ReactNode
  onCloseAutoFocus?: (event: Event) => void
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent onCloseAutoFocus={onCloseAutoFocus}>
        <DialogTitle>{name}</DialogTitle>
        <DialogDescription>{name}</DialogDescription>
        {children}
      </DialogContent>
    </Dialog>
  )
}

function Page({
  children,
  onCloseAutoFocus
}: {
  children?: ReactNode
  onCloseAutoFocus?: (event: Event) => void
}) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button onClick={() => setOpen(true)}>Row</button>
      <Opened
        open={open}
        onOpenChange={setOpen}
        onCloseAutoFocus={onCloseAutoFocus}
      >
        {children}
      </Opened>
    </>
  )
}

/** Radix moves the focus in a timeout after the dialog is gone. */
const settle = () => act(() => new Promise(resolve => setTimeout(resolve, 20)))

describe('focus after a dialog closes', () => {
  it('goes back to the element the dialog was opened from', async () => {
    render(<Page />)
    await userEvent.click(button('Row'))
    expect(button('Close')).toHaveFocus()
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(button('Row')).toHaveFocus())
  })

  it('does so when a field in the dialog took the focus by itself', async () => {
    render(
      <Page>
        <input aria-label="Name" autoFocus />
      </Page>
    )
    await userEvent.click(button('Row'))
    expect(screen.getByLabelText('Name')).toHaveFocus()
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(button('Row')).toHaveFocus())
  })

  it('goes back one dialog at a time', async () => {
    function Inner() {
      const [open, setOpen] = useState(false)
      return (
        <>
          <button onClick={() => setOpen(true)}>More</button>
          <Opened open={open} onOpenChange={setOpen} name="Inner" />
        </>
      )
    }
    render(
      <Page>
        <Inner />
      </Page>
    )
    await userEvent.click(button('Row'))
    await userEvent.click(button('More'))
    expect(screen.getByRole('dialog', { name: 'Inner' })).toBeInTheDocument()

    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(button('More')).toHaveFocus())
    expect(screen.getByRole('dialog', { name: 'Details' })).toBeInTheDocument()

    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(button('Row')).toHaveFocus())
  })

  it("goes to the menu's button when it was opened from a menu item", async () => {
    function Menu() {
      const [open, setOpen] = useState(false)
      return (
        <>
          <DropdownMenu>
            <DropdownMenuTrigger>Actions</DropdownMenuTrigger>
            <DropdownMenuContent>
              <DropdownMenuItem onSelect={() => setOpen(true)}>
                Edit
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <Opened open={open} onOpenChange={setOpen} />
        </>
      )
    }
    render(<Menu />)
    await userEvent.click(button('Actions'))
    await userEvent.click(screen.getByRole('menuitem', { name: 'Edit' }))
    await settle()
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(screen.getByRole('dialog')).toContainElement(
      document.activeElement as HTMLElement
    )

    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(button('Actions')).toHaveFocus())
  })

  it('leaves the focus alone when the page went away with the dialog', async () => {
    const { rerender } = render(<Page key="list" />)
    await userEvent.click(button('Row'))
    const row = document.querySelectorAll('button')[0]
    const focus = vi.spyOn(row, 'focus')
    rerender(<p>Another page</p>)
    await settle()
    expect(focus).not.toHaveBeenCalled()
    expect(document.body).toHaveFocus()
  })

  it('does not take the focus from the page that came next', async () => {
    function Shell({ next }: { next: boolean }) {
      return (
        <>
          {next ? <input aria-label="Search" autoFocus /> : null}
          <Shared open={!next} />
        </>
      )
    }
    function Shared({ open }: { open: boolean }) {
      const [asked, setAsked] = useState(false)
      return (
        <>
          <button onClick={() => setAsked(true)}>Menu</button>
          <Opened open={asked && open} onOpenChange={setAsked} />
        </>
      )
    }
    const { rerender } = render(<Shell next={false} />)
    await userEvent.click(button('Menu'))
    rerender(<Shell next />)
    // The field of the new page, whatever its `autoFocus` did under the trap.
    act(() => screen.getByLabelText('Search').focus())
    await settle()
    expect(screen.getByLabelText('Search')).toHaveFocus()
  })

  it("leaves it to the caller's own onCloseAutoFocus", async () => {
    render(<Page onCloseAutoFocus={event => event.preventDefault()} />)
    await userEvent.click(button('Row'))
    await userEvent.keyboard('{Escape}')
    await settle()
    expect(document.body).toHaveFocus()
  })

  it.each(['alert dialog', 'sheet'])('works for the %s too', async kind => {
    function Other() {
      const [open, setOpen] = useState(false)
      return (
        <>
          <button onClick={() => setOpen(true)}>Row</button>
          {kind === 'sheet' ? (
            <Sheet open={open} onOpenChange={setOpen}>
              <SheetContent>
                <SheetTitle>Panel</SheetTitle>
                <SheetDescription>Panel</SheetDescription>
              </SheetContent>
            </Sheet>
          ) : (
            <AlertDialog open={open} onOpenChange={setOpen}>
              <AlertDialogContent>
                <AlertDialogTitle>Sure?</AlertDialogTitle>
                <AlertDialogDescription>Sure?</AlertDialogDescription>
                <AlertDialogCancel>Cancel</AlertDialogCancel>
              </AlertDialogContent>
            </AlertDialog>
          )}
        </>
      )
    }
    render(<Other />)
    const row = button('Row')
    await userEvent.click(row)
    expect(row).not.toHaveFocus()
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(button('Row')).toHaveFocus())
  })
})

import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'

vi.mock('@/components/admin/auth-context', () => ({
  useAuth: () => ({ signer: null, requestSigner: vi.fn() })
}))
vi.mock('@/lib/client/hooks/use-blossom-upload', () => ({
  useBlossomUpload: () => ({ upload: vi.fn(), progress: 0, hasServers: true })
}))
vi.mock('@/lib/client/nostr-publish', () => ({
  fetchIdentityClaims: vi.fn(),
  publishProfile: vi.fn(),
  setNip05Claim: vi.fn()
}))
vi.mock('@/lib/client/nip05-claim-status', () => ({
  usePrimaryAddress: () => null,
  writeClaimStatus: vi.fn()
}))

// The cropper's chunk stays pending until the test lets it through.
const cropper = vi.hoisted(() => {
  let arrive = () => {}
  const arrived = new Promise<void>(resolve => {
    arrive = resolve
  })
  return { arrived, arrive }
})
vi.mock('@/components/admin/image-crop-dialog', async () => {
  await cropper.arrived
  return {
    ImageCropDialog: ({ open, title }: { open: boolean; title: string }) =>
      open ? <div data-testid="cropper">{title}</div> : null
  }
})

import { EditProfileDialog } from '@/components/admin/edit-profile-dialog'
import { publishProfile } from '@/lib/client/nostr-publish'

it('shows a spinner while the image cropper downloads', async () => {
  render(
    <EditProfileDialog
      open
      onOpenChange={() => {}}
      profile={null}
      pubkey={'ab'.repeat(32)}
      onPublished={() => {}}
    />
  )

  const [, avatarInput] =
    document.querySelectorAll<HTMLInputElement>('input[type="file"]')
  await userEvent.upload(
    avatarInput,
    new File(['image'], 'me.png', { type: 'image/png' })
  )

  const loading = await screen.findByRole('status', {
    name: 'Loading image cropper'
  })
  expect(loading.querySelector('svg')).not.toBeNull()

  cropper.arrive()
  expect((await screen.findByTestId('cropper')).textContent).toBe('Crop avatar')
  await waitFor(() => expect(screen.queryByRole('status')).toBeNull())
})

it('leaves the short name alone when the display name was not edited', async () => {
  vi.mocked(publishProfile).mockResolvedValue({} as never)
  render(
    <EditProfileDialog
      open
      onOpenChange={() => {}}
      profile={{
        pubkey: 'ab'.repeat(32),
        npub: 'npub1x',
        name: 'ana',
        displayName: 'Ana',
        fetchedAt: 1
      }}
      pubkey={'ab'.repeat(32)}
      onPublished={() => {}}
    />
  )

  await userEvent.click(screen.getByRole('button', { name: /save|publish/i }))

  await waitFor(() => expect(publishProfile).toHaveBeenCalled())
  expect(vi.mocked(publishProfile).mock.calls[0][2]).toMatchObject({
    name: 'ana',
    displayName: 'Ana'
  })
})

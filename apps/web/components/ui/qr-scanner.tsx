'use client'

import { useEffect, useRef, useState } from 'react'
import type { BrowserMultiFormatReader } from '@zxing/library'
import { Button } from './button'
import { Dialog, DialogContent, DialogTitle, DialogDescription } from './dialog'
import { AlertCircle, Camera, Loader2, ScanQrCode, X } from 'lucide-react'

interface QRScannerProps {
  onScan: (result: string) => void
  onError?: (error: string) => void
  children?: React.ReactNode
}

export function QRScanner({ onScan, onError, children }: QRScannerProps) {
  const [isOpen, setIsOpen] = useState(false)
  const [isScanning, setIsScanning] = useState(false)
  const [isInitializing, setIsInitializing] = useState(false)
  const [error, setError] = useState<string>('')
  const [hasPermission, setHasPermission] = useState<boolean | null>(null)
  const videoRef = useRef<HTMLVideoElement>(null)
  const readerRef = useRef<BrowserMultiFormatReader | null>(null)

  useEffect(() => {
    return () => {
      if (readerRef.current) {
        readerRef.current.reset()
        readerRef.current = null
      }
    }
  }, [])

  const checkCameraPermission = async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment' }
      })
      stream.getTracks().forEach(track => track.stop())
      setHasPermission(true)
      return true
    } catch (err) {
      console.error('Camera permission denied:', err)
      setHasPermission(false)
      setError('Camera permission is required to scan QR codes')
      return false
    }
  }

  const startScanning = async () => {
    if (!videoRef.current) return

    try {
      setIsInitializing(true)
      setIsScanning(false)
      setError('')

      // Check camera permission first
      const hasPermission = await checkCameraPermission()
      if (!hasPermission) {
        setIsInitializing(false)
        return
      }

      // Loaded on demand: @zxing is ~108KB gz and every importer of this
      // component would otherwise ship it just to render the trigger.
      const { BrowserMultiFormatReader, NotFoundException } =
        await import('@zxing/library')
      if (!readerRef.current) {
        readerRef.current = new BrowserMultiFormatReader()
      }

      const videoDevices = await navigator.mediaDevices.enumerateDevices()
      const cameras = videoDevices.filter(
        device => device.kind === 'videoinput'
      )

      if (cameras.length === 0) {
        throw new Error('No camera devices found')
      }

      // Prefer back/rear camera for mobile devices
      const selectedDevice =
        cameras.find(
          (device: MediaDeviceInfo) =>
            device.label.toLowerCase().includes('back') ||
            device.label.toLowerCase().includes('rear') ||
            device.label.toLowerCase().includes('environment')
        ) || cameras[0]

      setIsInitializing(false)
      setIsScanning(true)

      readerRef.current.decodeFromVideoDevice(
        selectedDevice.deviceId,
        videoRef.current,
        (result, error) => {
          if (result) {
            const text = result.getText()
            onScan(text)
            handleClose()
          }
          // Only log non-NotFoundException errors to avoid spam
          if (error && !(error instanceof NotFoundException)) {
            console.warn('QR Scanner decode error:', error)
          }
        }
      )
    } catch (err) {
      const errorMessage =
        err instanceof Error ? err.message : 'Failed to start camera'
      setError(errorMessage)
      onError?.(errorMessage)
      setIsInitializing(false)
      setIsScanning(false)
    }
  }

  const handleClose = () => {
    if (readerRef.current) {
      readerRef.current.reset()
    }
    setIsScanning(false)
    setIsInitializing(false)
    setError('')
    setHasPermission(null)
    setIsOpen(false)
  }

  const handleOpen = () => {
    setIsOpen(true)
    // Start scanning after dialog opens with a small delay
    setTimeout(startScanning, 300)
  }

  return (
    <>
      {children ? (
        <div onClick={handleOpen} className="cursor-pointer">
          {children}
        </div>
      ) : (
        <Button type="button" variant="outline" size="sm" onClick={handleOpen}>
          <ScanQrCode />
          Scan QR
        </Button>
      )}

      <Dialog open={isOpen} onOpenChange={handleClose}>
        {/* Full-bleed camera: no card, no rim. The dialog's own close button
            is hidden because the header below carries one. */}
        <DialogContent className="m-0 h-dvh max-h-none w-screen max-w-none overflow-hidden rounded-none border-0 bg-black! bg-none! p-0 shadow-none! [&>button]:hidden">
          {/* Radix requires a DialogTitle+DialogDescription to be associated
              with every DialogContent; otherwise screen readers can't
              announce the dialog and Radix logs a runtime warning. The
              description is visually hidden because the camera view +
              scanning frame convey the purpose visually. */}
          <DialogDescription className="sr-only">
            Use your device camera to scan a QR code.
          </DialogDescription>

          {/* Header */}
          <div className="absolute inset-x-0 top-0 z-10 flex items-center justify-between bg-linear-to-b from-black/70 to-transparent px-4 pb-8 pt-[calc(1rem+env(safe-area-inset-top))]">
            <DialogTitle className="text-lg font-semibold tracking-tight text-foreground">
              Scan QR code
            </DialogTitle>
            <Button
              variant="secondary"
              size="icon"
              onClick={handleClose}
              aria-label="Close"
            >
              <X />
            </Button>
          </div>

          {/* Video container */}
          <div className="relative h-full w-full overflow-hidden">
            <video
              ref={videoRef}
              className="h-full w-full object-cover"
              playsInline
              muted
              autoPlay
            />

            {/* Viewfinder: a clear window in a black 62% scrim (the window's
                own spread shadow is the scrim, not a glow), with corner
                brackets in the light step of the tone. */}
            {isScanning && (
              <div className="pointer-events-none absolute inset-0 animate-fade">
                <div className="absolute left-1/2 top-1/2 size-[min(72vw,18rem)] -translate-x-1/2 -translate-y-[58%] rounded-3xl shadow-[0_0_0_100vmax_rgb(0_0_0/0.62)]">
                  <div className="absolute -left-px -top-px size-10 rounded-tl-3xl border-l-[3px] border-t-[3px] border-tone-light" />
                  <div className="absolute -right-px -top-px size-10 rounded-tr-3xl border-r-[3px] border-t-[3px] border-tone-light" />
                  <div className="absolute -bottom-px -left-px size-10 rounded-bl-3xl border-b-[3px] border-l-[3px] border-tone-light" />
                  <div className="absolute -bottom-px -right-px size-10 rounded-br-3xl border-b-[3px] border-r-[3px] border-tone-light" />

                  {/* The one thing that moves while scanning */}
                  <div className="absolute inset-x-8 top-1/2 h-0.5 animate-pulse rounded-pill bg-tone-light" />
                </div>
              </div>
            )}

            {/* Loading state */}
            {(isInitializing || (!isScanning && !error)) && (
              <div className="absolute inset-0 flex items-center justify-center bg-black/70">
                <div className="flex flex-col items-center gap-4 text-center">
                  <span className="grid size-16 place-items-center rounded-full bg-white/8 text-tone-light">
                    <Camera className="size-7" />
                  </span>
                  <p className="flex items-center gap-2 text-base text-muted-foreground">
                    <Loader2 className="size-4 animate-spin text-tone-light" />
                    {isInitializing ? 'Preparing camera…' : 'Starting camera…'}
                  </p>
                </div>
              </div>
            )}

            {/* Error state */}
            {error && (
              <div className="absolute inset-0 flex items-center justify-center bg-black/70 px-6">
                <div className="flex w-full max-w-sm animate-pop flex-col items-center text-center">
                  <span className="mb-5 grid size-16 place-items-center rounded-full bg-danger/14 text-danger">
                    <AlertCircle className="size-7" />
                  </span>
                  <p className="mb-2 text-xl font-semibold tracking-tight text-foreground">
                    Couldn’t start the camera.
                  </p>
                  <p className="mb-7 text-[15px] leading-normal text-muted-foreground">
                    {error}
                  </p>
                  <div className="flex w-full gap-3">
                    <Button
                      variant="secondary"
                      onClick={handleClose}
                      className="flex-1"
                    >
                      Cancel
                    </Button>
                    <Button
                      onClick={startScanning}
                      className="flex-1"
                      disabled={isInitializing}
                    >
                      Try again
                    </Button>
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Bottom instructions */}
          {isScanning && (
            <div className="absolute inset-x-0 bottom-0 flex justify-center px-6 pb-[calc(2rem+env(safe-area-inset-bottom))]">
              <p className="rounded-pill bg-black/62 px-4 py-2.5 text-center text-sm font-medium text-foreground">
                Hold the QR code inside the frame.
              </p>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </>
  )
}

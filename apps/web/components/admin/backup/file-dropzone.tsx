'use client'

import { useRef, useState } from 'react'
import { FileArchive, UploadCloud, X } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

function humanSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function isBackupFile(file: File): boolean {
  const name = file.name.toLowerCase()
  return (
    name.endsWith('.zip') ||
    name.endsWith('.enc') ||
    file.type === 'application/zip'
  )
}

/** Drag-and-drop / picker restricted to `.zip` / `.zip.enc` archives. */
export function FileDropzone({
  file,
  onFile,
  disabled = false
}: {
  file: File | null
  onFile: (file: File | null) => void
  disabled?: boolean
}) {
  const [dragging, setDragging] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)

  function accept(candidate: File | undefined | null) {
    if (!candidate) return
    if (!isBackupFile(candidate)) {
      toast.error('Only .zip backup archives are accepted.')
      return
    }
    onFile(candidate)
  }

  if (file) {
    return (
      <div className="lw-tint flex animate-pop items-center gap-3.5 rounded-2xl p-4">
        <span className="grid size-11 shrink-0 place-items-center rounded-lg bg-primary/16 text-tone-light">
          <FileArchive aria-hidden className="size-5" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="truncate text-[15px] font-semibold">{file.name}</p>
          <p className="mt-0.5 text-[13px] tabular-nums text-muted-foreground">
            {humanSize(file.size)}
          </p>
        </div>
        <Button
          variant="ghost"
          size="icon"
          onClick={() => onFile(null)}
          disabled={disabled}
          aria-label="Remove file"
        >
          <X className="size-4" />
        </Button>
      </div>
    )
  }

  return (
    <div
      onDragOver={event => {
        event.preventDefault()
        if (!disabled) setDragging(true)
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={event => {
        event.preventDefault()
        setDragging(false)
        if (disabled) return
        accept(event.dataTransfer.files?.[0])
      }}
      className={cn(
        'flex flex-col items-center justify-center gap-4 rounded-2xl border-[1.5px] border-dashed px-6 py-12 text-center transition-colors',
        dragging ? 'border-tone-light bg-primary/6' : 'border-white/20',
        disabled && 'pointer-events-none opacity-40'
      )}
    >
      <span
        className={cn(
          'grid size-14 place-items-center rounded-full transition-[background-color,color,scale] duration-200 ease-pop',
          dragging
            ? 'scale-110 bg-primary/16 text-tone-light'
            : 'bg-white/8 text-muted-foreground'
        )}
      >
        <UploadCloud aria-hidden className="size-6" />
      </span>
      <div className="space-y-1.5">
        <p className="text-base font-semibold">Drag & drop your backup here</p>
        <p className="text-[13px] text-muted-foreground">
          .zip or .zip.enc, up to 100 MB
        </p>
      </div>
      <Button
        variant="secondary"
        size="sm"
        onClick={() => inputRef.current?.click()}
        disabled={disabled}
      >
        Choose file
      </Button>
      <input
        ref={inputRef}
        type="file"
        accept=".zip,.enc,application/zip"
        className="hidden"
        onChange={event => accept(event.target.files?.[0])}
      />
    </div>
  )
}

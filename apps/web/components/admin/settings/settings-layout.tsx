import * as React from 'react'
import { CircleAlert, CircleCheck, Info, TriangleAlert } from 'lucide-react'
import { Label } from '@/components/ui/label'
import { Alert } from '@/components/ui/alert'
import {
  Field as UiField,
  FieldDescription,
  FieldError,
  FieldLabel
} from '@/components/ui/field'
import { cn } from '@/lib/utils'

// The settings area's layout idiom, shared by every tab: a page is a stack of
// cards, a card is a section (title + description beside its controls), and a
// section holds fields, switch rows and notices. Presentation only — every
// tab keeps its own state and save model.

/** A tab's body: a centred column of section cards that fade in, staggered. */
export function SettingsPage({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn(
        'stagger-in mx-auto flex w-full max-w-[1024px] flex-col gap-4 px-4 pb-12 pt-6 sm:px-6 sm:pt-8',
        className
      )}
      {...props}
    />
  )
}

interface SettingsSectionProps extends Omit<
  React.HTMLAttributes<HTMLElement>,
  'title'
> {
  title: React.ReactNode
  description?: React.ReactNode
  /** Danger zone: the card takes the danger tint and a danger title. */
  danger?: boolean
  /** Stack the header above the controls instead of beside them. */
  stacked?: boolean
}

/** One card: what the section is on the left, its controls on the right. */
export function SettingsSection({
  title,
  description,
  danger,
  stacked,
  className,
  children,
  ...props
}: SettingsSectionProps) {
  return (
    <section
      className={cn(
        'grid min-w-0 gap-5 rounded-3xl p-5 sm:p-7',
        !stacked && 'md:grid-cols-[240px_minmax(0,1fr)] md:gap-10',
        danger ? 'lw-tint lw-tint-danger' : 'lw-card',
        className
      )}
      {...props}
    >
      <header className="min-w-0">
        <h3
          className={cn(
            'text-[17px] font-semibold leading-snug tracking-tight',
            danger && 'flex items-center gap-2 text-danger'
          )}
        >
          {danger && <TriangleAlert className="size-4 shrink-0" />}
          {title}
        </h3>
        {description && (
          <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground">
            {description}
          </p>
        )}
      </header>
      <div className="flex min-w-0 flex-col gap-5">{children}</div>
    </section>
  )
}

interface SettingRowProps {
  title: React.ReactNode
  description?: React.ReactNode
  /** Ties the title to its control (rendered as a `<label>`). */
  htmlFor?: string
  /** The control on the right: a switch, usually. */
  children: React.ReactNode
  className?: string
}

/** A switch row: title and description on the left, the control on the right. */
export function SettingRow({
  title,
  description,
  htmlFor,
  children,
  className
}: SettingRowProps) {
  return (
    <div className={cn('flex items-start justify-between gap-4', className)}>
      <div className="min-w-0">
        {htmlFor ? (
          <Label htmlFor={htmlFor} className="text-sm font-medium leading-snug">
            {title}
          </Label>
        ) : (
          <p className="text-sm font-medium leading-snug">{title}</p>
        )}
        {description && (
          <div className="mt-1 text-[13px] leading-relaxed text-muted-foreground">
            {description}
          </div>
        )}
      </div>
      <div className="flex min-h-6 shrink-0 items-center">{children}</div>
    </div>
  )
}

/**
 * The line under a field: the kit's FieldDescription / FieldError, plus a
 * warning in the same shape. A state colour always comes with its icon.
 */
export function FieldMessage({
  variant = 'hint',
  className,
  children
}: {
  variant?: 'hint' | 'error' | 'warning'
  className?: string
  children: React.ReactNode
}) {
  if (variant === 'hint') {
    return <FieldDescription className={className}>{children}</FieldDescription>
  }
  if (variant === 'error') {
    return (
      <FieldError className={className}>
        <span className="min-w-0">{children}</span>
      </FieldError>
    )
  }
  return (
    <p
      className={cn(
        'flex animate-field-in items-start gap-1.5 text-[13px] leading-snug text-warning',
        className
      )}
    >
      <TriangleAlert aria-hidden className="mt-px size-3.5 shrink-0" />
      <span className="min-w-0">{children}</span>
    </p>
  )
}

interface FieldProps {
  label: React.ReactNode
  htmlFor?: string
  /** Shown under the control when there is no error or warning. */
  hint?: React.ReactNode
  error?: React.ReactNode
  warning?: React.ReactNode
  className?: string
  children: React.ReactNode
}

/** A labelled control with one message line: error, else warning, else hint. */
export function Field({
  label,
  htmlFor,
  hint,
  error,
  warning,
  className,
  children
}: FieldProps) {
  return (
    <UiField className={cn('min-w-0', className)}>
      <FieldLabel
        htmlFor={htmlFor}
        className="flex flex-wrap items-center gap-2 text-sm font-medium"
      >
        {label}
      </FieldLabel>
      {children}
      {error ? (
        <FieldMessage variant="error">{error}</FieldMessage>
      ) : warning ? (
        <FieldMessage variant="warning">{warning}</FieldMessage>
      ) : hint ? (
        <FieldMessage>{hint}</FieldMessage>
      ) : null}
    </UiField>
  )
}

const NOTICE = {
  tone: { alert: 'default', Icon: Info },
  success: { alert: 'success', Icon: CircleCheck },
  warning: { alert: 'warning', Icon: TriangleAlert },
  danger: { alert: 'destructive', Icon: CircleAlert }
} as const

interface NoticeProps extends Omit<
  React.HTMLAttributes<HTMLDivElement>,
  'title'
> {
  variant?: keyof typeof NOTICE | 'neutral'
  title?: React.ReactNode
  /** Replaces the variant's icon. */
  icon?: React.ComponentType<{ className?: string }>
}

/**
 * A notice inside a section: the kit's Alert (a static one, so it is a
 * polite `status`, not an interrupting `alert`), or a quiet inset panel for
 * the neutral variant.
 */
export function Notice({
  variant = 'neutral',
  title,
  icon,
  className,
  children,
  ...props
}: NoticeProps) {
  const body = (
    <div className="min-w-0 flex-1 text-[13.5px] leading-relaxed text-muted-foreground">
      {title && (
        <p className="text-sm font-semibold leading-snug text-foreground">
          {title}
        </p>
      )}
      {children}
    </div>
  )
  if (variant === 'neutral') {
    const Icon = icon ?? Info
    return (
      <div
        className={cn('lw-inset flex gap-3 rounded-xl px-4 py-3.5', className)}
        {...props}
      >
        <Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        {body}
      </div>
    )
  }
  const style = NOTICE[variant]
  const Icon = icon ?? style.Icon
  return (
    <Alert variant={style.alert} role="status" className={className} {...props}>
      <Icon className="size-4" />
      {body}
    </Alert>
  )
}

/** A value shown as data: mono, on a quiet tile, never wrapping the layout. */
export function DataTile({
  label,
  value,
  className,
  children
}: {
  label: React.ReactNode
  value: string
  className?: string
  /** A trailing control, e.g. a copy button. */
  children?: React.ReactNode
}) {
  return (
    <div
      className={cn(
        'lw-inset flex min-w-0 items-center gap-3 rounded-lg px-3.5 py-2.5',
        className
      )}
    >
      <div className="min-w-0 flex-1">
        <p className="lw-label">{label}</p>
        <p
          className="mt-1.5 truncate font-mono text-sm text-foreground"
          title={value}
        >
          {value}
        </p>
      </div>
      {children}
    </div>
  )
}

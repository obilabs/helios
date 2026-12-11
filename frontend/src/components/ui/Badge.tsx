/**
 * Badge Component - Simple status and tag badges
 */
import { cn } from '@/lib/utils'

export interface BadgeProps {
  children: React.ReactNode
  variant?: 'default' | 'outline' | 'blue' | 'green' | 'purple' | 'gray' | 'red' | 'yellow'
  size?: 'sm' | 'md'
  className?: string
}

const variantClasses: Record<string, string> = {
  default: 'bg-[color:var(--ob-surface-page)] text-[color:var(--ob-text)]',
  outline: 'border border-[color:var(--ob-border-strong)] text-[color:var(--ob-text-muted)] bg-transparent',
  blue: 'bg-[color:rgb(var(--ob-blue-bg-900))] text-[color:rgb(var(--ob-blue-tx-200))]',
  green: 'bg-[color:rgb(var(--ob-green-bg-900))] text-[color:rgb(var(--ob-green-tx-200))]',
  purple: 'bg-[color:rgb(var(--ob-accent-bg-900))] text-[color:rgb(var(--ob-accent-tx-200))]',
  gray: 'bg-[color:var(--ob-surface-page)] text-[color:var(--ob-text-muted)]',
  red: 'bg-[color:rgb(var(--ob-red-bg-900))] text-[color:rgb(var(--ob-red-tx-200))]',
  yellow: 'bg-[color:rgb(var(--ob-yellow-bg-900))] text-[color:rgb(var(--ob-yellow-tx-200))]',
}

const sizeClasses: Record<string, string> = {
  sm: 'px-1.5 py-0.5 text-xs',
  md: 'px-2 py-1 text-xs',
}

export function Badge({
  children,
  variant = 'default',
  size = 'md',
  className,
}: BadgeProps) {
  return (
    <span
      className={cn(
        'inline-flex items-center font-medium rounded-md whitespace-nowrap',
        variantClasses[variant],
        sizeClasses[size],
        className
      )}
    >
      {children}
    </span>
  )
}

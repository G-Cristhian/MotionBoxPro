import { useRef, type ReactNode } from 'react'
import { Tabs } from 'radix-ui'
import { useScrollFade } from '@/lib/scrollFade'
import './KeptTabs.css'

export interface KeptTab {
  value: string
  label: ReactNode
  content: ReactNode
}

/**
 * Tabs whose panels all stay mounted, the inactive ones hidden. A tab's state (a half-filled form, a video check's
 * answer, an export still downloading, a camera row that will take focus back) survives a switch to another tab.
 * Radix gives the keyboard and screen-reader behaviour: arrow keys move between tabs, Tab goes into the panel.
 */
export function KeptTabs({
  value,
  onValueChange,
  label,
  tabs,
  className = '',
  listClassName = '',
}: {
  value: string
  onValueChange: (value: string) => void
  /** names the row of tabs for screen readers */
  label: string
  tabs: KeptTab[]
  className?: string
  listClassName?: string
}) {
  // a row too wide for its box (a narrow phone, the largest text size) scrolls sideways; the right edge fades while
  // more tabs are hidden there (motion page review, 2026-11-30)
  const list = useRef<HTMLDivElement>(null)
  useScrollFade(list)
  return (
    <Tabs.Root className={`ktabs ${className}`} value={value} onValueChange={onValueChange}>
      <Tabs.List ref={list} className={`ktabs__list ${listClassName}`} aria-label={label}>
        {tabs.map((t) => (
          <Tabs.Trigger key={t.value} value={t.value} className="ktabs__tab">
            <span className="ktabs__label">{t.label}</span>
          </Tabs.Trigger>
        ))}
      </Tabs.List>
      {tabs.map((t) => (
        <Tabs.Content key={t.value} value={t.value} forceMount hidden={t.value !== value} className="ktabs__panel">
          {t.content}
        </Tabs.Content>
      ))}
    </Tabs.Root>
  )
}

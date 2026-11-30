import type { ReactNode } from 'react'
import { DropdownMenu } from 'radix-ui'
import { CalendarIcon, CheckIcon, ChevronDownIcon, ClockIcon, LayersIcon, SortAZIcon, SortIcon } from '@/components/ui/Icons'
import { motionStatusLabel } from '@/lib/motions'
import { DEFAULT_DIR, SORT_LABEL, STATUS_FILTERS, type SortDir, type SortKey } from './motionsView'
import '@/components/ui/popout.css'

/**
 * The toolbar dropdowns as popouts (popout concepts 11 and 12): a filter and a sort. Radix's DropdownMenu gives the
 * keyboard and screen-reader behaviour the native selects had: arrow keys, type-ahead, Escape, focus back on the button.
 * FilterMenu and ChoiceSortMenu take their options, so the Motions and Recordings pages share one look;
 * StatusFilterMenu and SortMenu are the Motions page's.
 */

function Trigger({ label, icon, children }: { label: string; icon?: ReactNode; children: ReactNode }) {
  return (
    <DropdownMenu.Trigger className={`mselect__btn${icon ? ' mselect__btn--icon' : ''}`} aria-label={label}>
      {icon && <span className="mselect__icon">{icon}</span>}
      <span>{children}</span>
      <span className="mselect__chevron">
        <ChevronDownIcon size={16} />
      </span>
    </DropdownMenu.Trigger>
  )
}

const Check = () => (
  // inside a fixed-width span, so the counts line up whether or not a row is ticked
  <DropdownMenu.ItemIndicator>
    <CheckIcon size={16} />
  </DropdownMenu.ItemIndicator>
)

export interface FilterOption {
  /** '' is "all" */
  value: string
  label: string
  /** the pop-dot colour class suffix (pop-dot--<dot>) */
  dot: string
}

/** One of the options, each with its colour dot and how many items it would show. The first option is "all". */
export function FilterMenu({
  caption,
  options,
  value,
  onChange,
  counts,
}: {
  caption: string
  options: FilterOption[]
  value: string
  onChange: (value: string) => void
  /** items per option value */
  counts: Record<string, number>
}) {
  const current = options.find((o) => o.value === value) ?? options[0]

  return (
    <DropdownMenu.Root modal={false}>
      <Trigger label={`${caption}: ${current.label}`}>{current.label}</Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content className="pop-menu" align="end" sideOffset={8} style={{ width: 260 }}>
          <DropdownMenu.Label className="pop-menu__caption">{caption}</DropdownMenu.Label>
          <DropdownMenu.RadioGroup value={value} onValueChange={onChange}>
            {options.map((o) => (
              <DropdownMenu.RadioItem key={o.value || 'all'} value={o.value} className="pop-menu__item">
                <span className={`pop-dot pop-dot--${o.dot}`} aria-hidden="true" />
                <span className="pop-menu__label">{o.label}</span>
                <span className="pop-menu__end">
                  {counts[o.value] ?? 0}
                  <span className="pop-menu__check">
                    <Check />
                  </span>
                </span>
              </DropdownMenu.RadioItem>
            ))}
          </DropdownMenu.RadioGroup>
          <DropdownMenu.Separator className="pop-menu__sep" />
          <DropdownMenu.Item className="pop-menu__item pop-menu__center" disabled={!value} onSelect={() => onChange('')}>
            Clear filter
          </DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  )
}

/** "All statuses" or one status, each with its colour and how many motions have it. */
export function StatusFilterMenu({
  value,
  onChange,
  counts,
}: {
  value: string
  onChange: (status: string) => void
  /** motions per status, '' for all of them (statusCounts) */
  counts: Record<string, number>
}) {
  const options: FilterOption[] = [
    { value: '', label: 'All statuses', dot: 'all' },
    ...STATUS_FILTERS.map((s) => ({ value: s, label: motionStatusLabel(s), dot: s })),
  ]

  return <FilterMenu caption="Filter by status" options={options} value={value} onChange={onChange} counts={counts} />
}

/** The sort field, and Ascending or Descending. Picking a field starts it in its usual direction (defaultDir). */
export function ChoiceSortMenu<K extends string>({
  caption,
  labels,
  icons,
  defaultDir,
  sort,
  dir,
  onChange,
}: {
  caption: string
  labels: Record<K, string>
  icons: Record<K, ReactNode>
  defaultDir: Record<K, SortDir>
  sort: K
  dir: SortDir
  onChange: (sort: K, dir: SortDir) => void
}) {
  const dirName = dir === 'asc' ? 'ascending' : 'descending'

  return (
    <DropdownMenu.Root modal={false}>
      <Trigger label={`Sort by ${labels[sort]}, ${dirName}`} icon={<SortIcon size={17} />}>
        {labels[sort]}
      </Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content className="pop-menu" align="end" sideOffset={8} style={{ width: 270 }}>
          <DropdownMenu.Label className="pop-menu__caption">{caption}</DropdownMenu.Label>
          <DropdownMenu.RadioGroup value={sort} onValueChange={(k) => onChange(k as K, defaultDir[k as K])}>
            {(Object.keys(labels) as K[]).map((k) => (
              <DropdownMenu.RadioItem key={k} value={k} className="pop-menu__item">
                {icons[k]}
                <span className="pop-menu__label">{labels[k]}</span>
                <span className="pop-menu__end">
                  <span className="pop-menu__check">
                    <Check />
                  </span>
                </span>
              </DropdownMenu.RadioItem>
            ))}
          </DropdownMenu.RadioGroup>
          <DropdownMenu.Separator className="pop-menu__sep" />
          <DropdownMenu.Label className="pop-menu__caption">Direction</DropdownMenu.Label>
          {/* the menu stays open on a direction pick, so the effect can be seen and changed back */}
          <DropdownMenu.RadioGroup className="pop-seg" value={dir} onValueChange={(d) => onChange(sort, d as SortDir)}>
            <DropdownMenu.RadioItem value="asc" className="pop-menu__item" onSelect={(e) => e.preventDefault()}>
              Ascending
            </DropdownMenu.RadioItem>
            <DropdownMenu.RadioItem value="desc" className="pop-menu__item" onSelect={(e) => e.preventDefault()}>
              Descending
            </DropdownMenu.RadioItem>
          </DropdownMenu.RadioGroup>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  )
}

const SORT_ICON: Record<SortKey, ReactNode> = {
  name: <SortAZIcon />,
  updated: <ClockIcon />,
  created: <CalendarIcon />,
  status: <LayersIcon />,
}

/** The Motions page's sort. */
export function SortMenu({
  sort,
  dir,
  onChange,
}: {
  sort: SortKey
  dir: SortDir
  onChange: (sort: SortKey, dir: SortDir) => void
}) {
  return (
    <ChoiceSortMenu
      caption="Sort motions"
      labels={SORT_LABEL}
      icons={SORT_ICON}
      defaultDir={DEFAULT_DIR}
      sort={sort}
      dir={dir}
      onChange={onChange}
    />
  )
}

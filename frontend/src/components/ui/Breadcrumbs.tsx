import { Link } from 'react-router-dom'
import type { Crumb } from '@/features/motions/crumbs'

/**
 * A page's breadcrumb, one look on every page that has one: purple links, a grey "/" between them that screen
 * readers skip, and the page itself last, in bold, marked as the current page. `titled` shows the last step as the
 * page's title instead, larger and after a thin divider, as the motion and results page headers draw it (tab
 * mock-ups, 2026-11-30).
 */
export function Breadcrumbs({ items, titled = false }: { items: Crumb[]; titled?: boolean }) {
  return (
    <nav className="crumbs" aria-label="Breadcrumb">
      <ol className="crumbs__list">
        {items.map((item, i) => {
          const last = i === items.length - 1
          const title = last && titled
          return (
            <li key={`${i}-${item.label}`} className={title ? 'crumbs__item crumbs__item--title' : 'crumbs__item'}>
              {i > 0 && (
                <span className={title ? 'crumbs__divider' : 'crumbs__sep'} aria-hidden="true">
                  {title ? null : '/'}
                </span>
              )}
              {last ? (
                <b className={title ? 'crumbs__title' : undefined} aria-current="page">
                  {item.label}
                </b>
              ) : item.to ? (
                <Link to={item.to}>{item.label}</Link>
              ) : (
                <span>{item.label}</span>
              )}
            </li>
          )
        })}
      </ol>
    </nav>
  )
}

import { Link } from 'react-router-dom'
import type { Crumb } from '@/features/motions/crumbs'

/**
 * A page's breadcrumb, one look on every page that has one: purple links, a grey "/" between them that screen
 * readers skip, and the page itself last, in bold, marked as the current page.
 */
export function Breadcrumbs({ items }: { items: Crumb[] }) {
  return (
    <nav className="crumbs" aria-label="Breadcrumb">
      <ol className="crumbs__list">
        {items.map((item, i) => {
          const last = i === items.length - 1
          return (
            <li key={`${i}-${item.label}`} className="crumbs__item">
              {i > 0 && (
                <span className="crumbs__sep" aria-hidden="true">
                  /
                </span>
              )}
              {last ? (
                <b aria-current="page">{item.label}</b>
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

import { Link } from 'react-router-dom'
import { PLANS, formatSize, type PlanInfo } from '@/lib/plans'
import './pricing.css'

function features(plan: PlanInfo): string[] {
  return [
    `Recordings up to ${formatSize(plan.maxVideoBytes)} each`,
    `${formatSize(plan.storageBytes)} of video storage`,
    plan.id === 'silver' ? 'Upload and record as many videos as the storage allows' : 'Everything in Silver, with more room',
  ]
}

/** The plans, as a section of the landing page. Visitors are sent to sign up. */
export function PricingSection() {
  const silver = PLANS.silver
  const gold = PLANS.gold

  return (
    <section className="landing__section" id="pricing">
      <p className="landing__eyebrow">Pricing</p>
      <h2 className="landing__h2">Start free. Go Gold when you need more room.</h2>

      <ul className="pricing">
        <li className="pricing__card">
          <h3 className="pricing__name">{silver.name}</h3>
          <p className="pricing__price">{silver.price}</p>
          <ul className="pricing__features">
            {features(silver).map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
          <Link className="btn btn--ghost btn--block" to="/register">
            Start free
          </Link>
        </li>

        <li className="pricing__card pricing__card--gold">
          <h3 className="pricing__name">{gold.name}</h3>
          <p className="pricing__price">{gold.price}</p>
          <ul className="pricing__features">
            {features(gold).map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
          <Link className="btn btn--primary btn--block" to="/register">
            Get Gold
          </Link>
        </li>
      </ul>
    </section>
  )
}

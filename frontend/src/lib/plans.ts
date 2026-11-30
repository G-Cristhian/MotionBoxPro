// The Silver and Gold plans, and the Django calls that read or change them (backend/motionboxpro/apps/accounts/views.py).
// The limits here mirror backend/motionboxpro/apps/accounts/plans.py; the server still checks every upload.

import { DJANGO_URL, djangoJson } from '@/lib/django'

export const MB = 1024 * 1024
export const GB = 1024 * MB

export type PlanId = 'silver' | 'gold'

export interface PlanInfo {
  id: PlanId
  name: string
  /** Shown as is, e.g. "Free" or "$2.99 / month" */
  price: string
  /** The largest single recording */
  maxVideoBytes: number
  /** All the video the account keeps together */
  storageBytes: number
}

export const PLANS: Record<PlanId, PlanInfo> = {
  silver: { id: 'silver', name: 'Silver', price: 'Free', maxVideoBytes: 100 * MB, storageBytes: 1 * GB },
  gold: { id: 'gold', name: 'Gold', price: '$2.99 / month', maxVideoBytes: 250 * MB, storageBytes: 5 * GB },
}

/** No video is accepted above this, whatever the plan */
export const MAX_VIDEO_BYTES = 250 * MB

/** What the API returns for the logged-in user's plan. Sizes are in bytes. */
export interface PlanStatus {
  plan: PlanId
  /** the plan's name for people, e.g. "Silver" */
  plan_name: string
  max_video_bytes: number
  storage_bytes: number
  storage_used_bytes: number
}

/** The card a switch to Gold sends. It is checked on the server and not stored. */
export interface GoldCard {
  card_number: string
  expiry_month: number
  expiry_year: number
  cvc: string
}

const BASE = `${DJANGO_URL}/api/v1/auth/plan/`

export function fetchPlan(): Promise<PlanStatus> {
  return djangoJson<PlanStatus>(BASE)
}

export function switchToGold(card: GoldCard): Promise<PlanStatus> {
  return djangoJson<PlanStatus>(`${BASE}gold/`, { method: 'POST', body: JSON.stringify(card) })
}

export function switchToSilver(): Promise<PlanStatus> {
  return djangoJson<PlanStatus>(`${BASE}silver/`, { method: 'POST' })
}

/** A size for people: "250 MB", "1 GB", "1.5 GB". */
export function formatSize(bytes: number): string {
  if (bytes >= GB) return `${Number((bytes / GB).toFixed(1))} GB`

  return `${Math.round(bytes / MB)} MB`
}

/**
 * Why a file can't be uploaded on this plan, or null if it can. A quick check before the upload
 * starts, so a big file is not sent only to be refused. The server checks the same things.
 */
export function uploadProblem(file: File, status: PlanStatus): string | null {
  const plan = PLANS[status.plan]
  const upgrade = status.plan === 'silver' ? ' Switch to Gold for larger recordings.' : ''

  if (file.size > MAX_VIDEO_BYTES) {
    return `${file.name} is ${formatSize(file.size)}. Videos can be up to ${formatSize(MAX_VIDEO_BYTES)}.`
  }
  if (file.size > status.max_video_bytes) {
    return `${file.name} is ${formatSize(file.size)}. ${plan.name} recordings can be up to ${formatSize(status.max_video_bytes)}.${upgrade}`
  }
  if (status.storage_used_bytes + file.size > status.storage_bytes) {
    const more = status.plan === 'silver' ? ' Switch to Gold for more storage.' : ''

    return `Not enough ${plan.name} storage left: ${formatSize(status.storage_used_bytes)} used of ${formatSize(status.storage_bytes)}. Delete a recording to make room.${more}`
  }

  return null
}

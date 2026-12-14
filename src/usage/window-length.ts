const HOUR_MS = 60 * 60_000
const DAY_MS = 24 * HOUR_MS

/** Window lengths used to classify and display reported quota windows. */
export const WINDOW_LENGTH_MS = {
  fiveHour: 5 * HOUR_MS,
  weekly: 7 * DAY_MS,
  monthlyMin: 28 * DAY_MS,
  monthlyMax: 31 * DAY_MS,
} as const

/** Shared ±5% tolerance for provider classification, tracking and compact labels. */
export function matchesWindow(value: number, expected: number): boolean {
  return value >= expected * 0.95 && value <= expected * 1.05
}

import type { ModelEntry } from './common.js'

const gemini4 = ['low', 'medium', 'high', 'xhigh'] as const
const flashLite = ['minimal', 'low', 'medium', 'high'] as const
const profiles = [
  { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', levels: gemini4, defaultLevel: 'high' },
  { id: 'gemini-4-neon', name: 'Gemini 4 Neon', levels: gemini4, defaultLevel: 'high' },
  { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon', levels: ['low', 'medium', 'high'], defaultLevel: 'medium' },
  { id: 'gemini-3.5-flash-lite', name: 'Gemini 3.5 Flash-Lite', levels: flashLite, defaultLevel: 'low' },
  { id: 'gemini-flash-lite-latest', name: 'Gemini Flash-Lite (Latest)', levels: flashLite, defaultLevel: 'low' },
] as const

export const SINGLE_REQUEST_OUTPUT_CAP = 65_536
export const GOOGLE_AI_ULTRA_CONTEXT_WINDOW = 1_048_576
export const GOOGLE_AI_ULTRA_MODELS: ModelEntry[] = profiles.map(({ id, name }) => ({
  id, name, contextWindow: GOOGLE_AI_ULTRA_CONTEXT_WINDOW, maxTokens: SINGLE_REQUEST_OUTPUT_CAP, inputModalities: ['text', 'image'],
}))

export function bareGoogleModel(id: string): string {
  return id.replace(/^(?:(?:models|google|gemini)\/)+/, '')
}

export function googleThinkingProfile(model: string): { levels: readonly string[]; defaultLevel: string } | undefined {
  return profiles.find(profile => profile.id === bareGoogleModel(model))
}

export function googleThinkingConfig(model: string, effort?: string) {
  const profile = googleThinkingProfile(model)
  if (!profile) return {}
  const ladder = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']
  const off = effort === 'off' || effort === 'none' || effort === 'disabled'
  const requested = effort === undefined ? -1 : ladder.indexOf(effort)
  if (off) return { thinking_level: profile.levels[0] }
  const level = requested < 0 ? profile.defaultLevel
    : profile.levels.findLast(candidate => ladder.indexOf(candidate) <= requested) ?? profile.levels[0]
  return { thinking_level: level, thinking_summaries: 'auto' }
}

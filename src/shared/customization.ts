import type { Settings } from './api.ts'

// One source for the controls, host validation and runtime defaults. Server
// admission checks, grant boundaries and protocol limits remain independent.
export const numericOptions = {
  messageFontSize: { initial: 14, min: 12, max: 22 },
  concurrency: { initial: 6, min: 1, max: 16 },
  managerHistoryTurns: { initial: 3, min: 0, max: 10 },
  reviewMinutes: { initial: 10, min: 1, max: 1440 },
  followUpMinutes: { initial: 3, min: 1, max: 1440 },
  deadlineMinutes: { initial: 10, min: 1, max: 1440 },
  duplicateThreshold: { initial: 10, min: 1, max: 100 },
  inviteWaitMinutes: { initial: 10, min: 10, max: 1440 },
  mcpWaitMinutes: { initial: 10, min: 1, max: 15 },
  memoryLimit: { initial: 10, min: 1, max: 20 },
  knowledgeLimit: { initial: 5, min: 1, max: 20 },
  experienceLimit: { initial: 8, min: 1, max: 20 },
  skillLimit: { initial: 3, min: 1, max: 10 },
  privateHistoryLimit: { initial: 80, min: 0, max: 200 },
  contextWindow: { initial: 65536, min: 8192, max: 65536 },
  maxContinuations: { initial: 16, min: 0, max: 32 },
} as const
export type NumericOption = keyof typeof numericOptions
export type Customization = Record<NumericOption, number> & {
  sendShortcut: 'enter' | 'mod-enter'
  messageSpacing: 'normal' | 'compact' | 'relaxed'
  showMessageTime: boolean
  autoRegenerate: boolean
  skillSourceOpenai: boolean
  skillSourceAnthropic: boolean
  skillSourceCopilot: boolean
}
const defaults: Readonly<Customization> = Object.freeze({
  ...Object.fromEntries(Object.entries(numericOptions).map(([key, { initial }]) => [key, initial])) as Record<NumericOption, number>,
  sendShortcut: 'enter', messageSpacing: 'normal', showMessageTime: true,
  autoRegenerate: true,
  skillSourceOpenai: true, skillSourceAnthropic: true, skillSourceCopilot: true,
})
export function validOption(key: string, value: unknown): key is keyof Customization {
  if (Object.hasOwn(numericOptions, key)) {
    const { min, max } = numericOptions[key as NumericOption]
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max
  }
  if (key === 'sendShortcut') return value === 'enter' || value === 'mod-enter'
  if (key === 'messageSpacing') return value === 'normal' || value === 'compact' || value === 'relaxed'
  return ['showMessageTime','autoRegenerate','skillSourceOpenai','skillSourceAnthropic','skillSourceCopilot'].includes(key) && typeof value === 'boolean'
}

export function customizationOf(settings?: Pick<Settings,'customization'>): Customization {
  const result = { ...defaults }
  if (settings?.customization) {
    for (const [key, value] of Object.entries(settings.customization)) {
      if (validOption(key, value)) Object.assign(result, { [key]: value })
    }
  }
  return result
}

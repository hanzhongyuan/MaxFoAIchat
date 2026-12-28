/** Stable references stored with local avatar preferences. No file paths or remote URLs. */
export const avatarGroups = [
  'assistant','research','data','spreadsheet','writing','editor','documents','meeting','report','slides',
  'translation','email','planning','schedule','tutor','coding','creative','social','support','sales',
  'memory','knowledge','experience','audit','architecture','harness','product','verification','synthesis','manager',
] as const
export type AvatarGroup = typeof avatarGroups[number]
export const avatarSlots = 10
export function avatarKey(group: AvatarGroup, index: number) {
  return group + '-' + String(index + 1).padStart(2,'0')
}
const presets = new Set(avatarGroups.flatMap(group =>
  Array.from({length:avatarSlots}, (_,i) => avatarKey(group,i))))
export function isPreset(value: unknown): value is string {
  return typeof value === 'string' && presets.has(value)
}
export const photoPrefix = 'data:image/webp;base64,'
export const photoSize = 256

export interface MaxfoDesktop {
  chooseFolder(): Promise<string | null>
  chooseFile(): Promise<string | null>
  getAutoStart(): Promise<boolean>
  setAutoStart(enabled: boolean): Promise<boolean>
  onBeforeQuit(handler: () => Promise<void>): () => void
  setBadge(unread: number, pending: number, enabled: boolean): void
  hideToTray(): Promise<void>
  quit(): Promise<void>
}

declare global {
  interface Window {
    readonly maxfoDesktop?: Readonly<MaxfoDesktop>
  }
}

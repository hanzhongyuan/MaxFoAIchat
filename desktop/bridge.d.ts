export interface ServerList {
  current: string
  primary: string
  saved: string[]
}

export interface MaxfoDesktop {
  getServers(): Promise<ServerList | null>
  switchServer(address: string): Promise<{ error: string } | { current: true } | { restarting: true }>
  forgetServer(address: string): Promise<ServerList>
  chooseFolder(): Promise<string | null>
  chooseFile(): Promise<string | null>
  getAutoStart(): Promise<boolean>
  setAutoStart(enabled: boolean): Promise<boolean>
  onBeforeQuit(handler: () => Promise<void>): () => void
  setBadge(unread: number, pending: number, enabled: boolean): void
  setConnection(online: boolean): void
  onReconnect(callback: () => void): () => void
  hideToTray(): Promise<void>
  quit(): Promise<void>
}

declare global {
  interface Window {
    readonly maxfoDesktop?: Readonly<MaxfoDesktop>
  }
}

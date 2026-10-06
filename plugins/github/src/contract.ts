export type GitHubAccount =
  | { connected: false }
  | { connected: true; login: string; avatarUrl: string | null; scopes: string[] }

export type DeviceStart = { deviceCode: string; userCode: string; verificationUri: string; expiresIn: number; interval: number }

export type DevicePoll =
  | { status: 'pending'; slowDown: boolean }
  | { status: 'denied' | 'expired' }
  | { status: 'connected'; account: GitHubAccount }

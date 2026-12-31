// What the "New session" dialog decides (2026-12-30 / docs/ARCHITECTURE.md §9.14). `NewSession.tsx` only draws it.
//
// ⚠️ The button shows only for a PC whose agent carries `start-session` (it can be turned off there / fail-closed).
// ⚠️ The phone sends the folder's id, never a path. What may be started is decided on the PC (`agent/src/claude/start.ts`).

import { commandLikeMessage, looksLikeCommand, sendLimitBytes, sendTooLong, type AgentFeature, type StartAccount } from '../../../shared/types.ts'
import { t } from '../../../shared/i18n.ts'
import type { Transport } from '../transport/index.ts'

export interface StartHost {
  endpointId: string
  machine: string
  features: readonly AgentFeature[]
  transport: Transport
}

interface HostState {
  endpoint: { id: string; label: string }
  machine?: string | undefined
  features?: readonly AgentFeature[] | undefined
  error?: string | undefined
}

/** ★ The PCs a session can be started on now */
export function startHosts(states: readonly HostState[], transports: readonly Transport[]): StartHost[] {
  return states.flatMap((s) => {
    const transport = transports.find((x) => x.endpoint.id === s.endpoint.id)
    if (!transport || s.error !== undefined || !s.features?.includes('start-session')) return []
    return [{ endpointId: s.endpoint.id, machine: s.machine ?? s.endpoint.label, features: s.features, transport }]
  })
}

/** ★ The profile picked first: the one used last (the folders come newest first) */
export function firstAccount(accounts: readonly StartAccount[]): StartAccount | undefined {
  return [...accounts].sort((a, b) => (b.folders[0]?.lastUsed ?? '').localeCompare(a.folders[0]?.lastUsed ?? ''))[0]
}

export function folderLabel(f: { name: string; path: string }): string {
  return `${f.name}（${f.path}）`
}

/** Why the text cannot start a session. `''` = nothing is written yet (no message, the button stays off) */
export function startTextProblem(text: string, features: readonly AgentFeature[]): string | undefined {
  if (text.trim() === '') return ''
  if (looksLikeCommand(text)) return commandLikeMessage()
  if (sendTooLong(text.trim(), sendLimitBytes(features), false)) return t('長すぎます。短くしてください', 'Too long. Shorten it.')
  return undefined
}

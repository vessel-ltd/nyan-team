// What the "New session" dialog decides (2026-12-30 / docs/ARCHITECTURE.md §9.14). `NewSession.tsx` only draws it.
//
// ⚠️ The button shows only for a PC whose agent carries `start-session` (it can be turned off there / fail-closed).
// ⚠️ The phone sends the folder's id, never a path. What may be started is decided on the PC (`agent/src/claude/start.ts`).

import { commandLikeMessage, looksLikeCommand, sendLimitBytes, sendTooLong, type AgentFeature, type StartAccount, type StartOptions, type StartTool } from '../../../shared/types.ts'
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

type ToolChoice = StartOptions['tools'][number]

const TOOL_NAMES: Record<StartTool, string> = { claude: 'Claude Code', codex: 'Codex', agy: 'agy' }

/** ★ The tools this PC can start. ⚠️ One this app does not know (a newer agent) is left out */
export function startTools(options: StartOptions): ToolChoice[] {
  return options.tools.filter((x) => Object.hasOwn(TOOL_NAMES, x.tool))
}

export function toolName(tool: StartTool): string {
  return TOOL_NAMES[tool]
}

/** ★ The tool picked first: the first one with a folder to pick, else the first */
export function firstTool(tools: readonly ToolChoice[]): ToolChoice | undefined {
  return tools.find((x) => x.accounts.length > 0) ?? tools[0]
}

/** ★ Whether the dialog offers to start this tool first. `note` = it is not running; the PC says whether it can (`codex-launch`) */
export function canLaunch(choice: ToolChoice | undefined, features: readonly AgentFeature[]): boolean {
  return choice?.tool === 'codex' && choice.note !== undefined && features.includes('codex-launch')
}

/** ★ How long the dialog waits for Codex in all. ⚠️ Long: the first start ever copies about 500 MB on the PC */
const LAUNCH_GIVE_UP_MS = 60_000

/** ★ Have the PC start Codex (asked **once**), then read the choices until it is up. Throws what to show when it is not */
export async function launchAndWait(
  pc: Pick<Transport, 'launchCodex' | 'startOptions'>,
  now: () => number = Date.now,
  pause = (): Promise<void> => new Promise((r) => setTimeout(r, 1000)),
): Promise<ToolChoice[]> {
  const until = now() + LAUNCH_GIVE_UP_MS
  let list = startTools(await pc.launchCodex())
  const codex = (): ToolChoice | undefined => list.find((x) => x.tool === 'codex')
  while (codex()?.starting && now() < until) {
    await pause()
    // ⚠️ A read that fails is not the end of it: a phone loses its connection for a moment, and Codex still comes up
    list = await pc.startOptions().then(startTools, () => list)
  }
  const c = codex()
  if (c?.note === undefined) return list
  throw new Error(c.starting ? t('Codex の起動に時間がかかっています。少し待ってから、もう一度押してください。', 'Codex is taking long to start. Wait a little, then press again.') : c.note)
}

/** Why no folder can be picked: what the PC says, else how a folder gets here */
export function noFolderText(choice: ToolChoice): string {
  if (choice.note) return choice.note
  if (choice.tool === 'agy')
    return t(
      '選べるフォルダがありません。PC のフォルダで一度 agy を起動して信頼すると、ここに出ます。',
      'No folder to pick. Run agy once in a folder on the PC and trust it; it then shows up here.',
    )
  return choice.tool === 'codex'
    ? t(
        '選べるフォルダがありません。PC のフォルダで一度 codex を起動して信頼すると、ここに出ます。',
        'No folder to pick. Run codex once in a folder on the PC and trust it; it then shows up here.',
      )
    : t(
        '選べるフォルダがありません。PC のフォルダで一度 claude を起動して「信頼する」を選ぶと、ここに出ます。',
        'No folder to pick. Run claude once in a folder on the PC and accept the trust prompt; it then shows up here.',
      )
}

/** What the dialog says at its foot */
export function startNote(tool: StartTool | undefined): string {
  if (tool === 'agy')
    return t(
      'PC に窓は開きません。いつも auto モードで始まり、コマンドもほとんど確認なしで走ります。PC で続けるときは、先にここから終了してください（開くコマンドが出ます）。',
      'No window opens on the PC. It always starts in auto mode, and runs most commands without asking. To go on with it on the PC, end it here first (the command to open it is then shown).',
    )
  return tool === 'codex'
    ? t(
        'PC に窓は開きません。モデルと承認のしかたは、PC の Codex の設定のとおりです。PC で開く方法は、会話の一番上に出ます。',
        'No window opens on the PC. The model and the way it asks for approval are those of Codex on the PC. How to open it there is shown at the top of the session.',
      )
    : t('PC に窓は開きません。PC で開くときは、そのフォルダで claude agents から選びます。', 'No window opens on the PC. To open it there, pick it in claude agents.')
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

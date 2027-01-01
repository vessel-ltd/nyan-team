// ★ Which Codex conversations the phone started (2027-01-01 / docs/CODEX.md §8). They have no window on the PC, so only
//   these say how to open them there, and nothing on the phone points at a PC screen for them.
//
// ⚠️ An entry goes once its conversation closes: opened on the PC afterwards, it is an ordinary one.
// ⚠️ Kept in a file: the conversation outlives a restart of this agent. A broken file is left as it is (never written over);
//    all that is lost is how to open them on the PC.

import { readJsonFile, writeJson } from '../state.ts'

const FILE = 'codex-started.json'
/** More than anyone keeps open; the oldest go first */
const MAX = 200
/** How long a new one is not judged by a list of the open conversations: that list may have been asked for before it */
const NEW_MS = 60_000

export class StartedThreads {
  #ids = new Set<string>()
  /** When each was added in this run */
  #added = new Map<string, number>()
  #loaded: Promise<void> | undefined
  #broken = false
  #saving: Promise<void> = Promise.resolve()

  load(): Promise<void> {
    this.#loaded ??= (async () => {
      const file = await readJsonFile<{ v?: unknown; ids?: unknown }>(FILE)
      if (file.kind === 'missing') return
      const ids = file.kind === 'ok' && file.value.v === 1 ? file.value.ids : undefined
      if (!Array.isArray(ids) || !ids.every((x) => typeof x === 'string')) {
        this.#broken = true
        console.warn(`[codex] ⚠️ ${FILE} cannot be used (left as it is): the phone does not say how to open the conversations it started on the PC`)
        return
      }
      // ⚠️ What was added while this read ran stays, and is the newer
      this.#ids = new Set([...ids, ...this.#ids])
    })()
    return this.#loaded
  }

  has(sessionId: string): boolean {
    return this.#ids.has(sessionId)
  }

  async add(sessionId: string): Promise<void> {
    this.#ids.add(sessionId)
    this.#added.set(sessionId, Date.now())
    while (this.#ids.size > MAX) this.#drop(this.#ids.values().next().value as string)
    await this.#save()
  }

  /** ★ Forget those a list of the open conversations does not hold (`over`), but not one just started (`NEW_MS`) */
  dropMissing(over: (sessionId: string) => boolean): Promise<void> {
    return this.dropWhere((id) => over(id) && Date.now() - (this.#added.get(id) ?? 0) >= NEW_MS)
  }

  #drop(id: string): void {
    this.#ids.delete(id)
    this.#added.delete(id)
  }

  /** Forget every entry this says is over. ⚠️ Waits for the file: one that closed right after our start must go too */
  async dropWhere(over: (sessionId: string) => boolean): Promise<void> {
    await this.load()
    const gone = [...this.#ids].filter(over)
    if (gone.length === 0) return
    for (const id of gone) this.#drop(id)
    await this.#save()
  }

  /** ⚠️ One write at a time, each with the ids of that moment. Never throws */
  #save(): Promise<void> {
    this.#saving = this.#saving.then(async () => {
      await this.load()
      if (this.#broken) return
      await writeJson(FILE, { v: 1, ids: [...this.#ids] })
    }).catch((err: unknown) => console.warn(`[codex] ⚠️ could not save ${FILE} (${(err as NodeJS.ErrnoException)?.code ?? 'error'})`))
    return this.#saving
  }
}

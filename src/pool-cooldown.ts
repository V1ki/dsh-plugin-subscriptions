/**
 * Durable pool-cooldown switch for the Settings toggle.
 *
 * The plugin config (`pool.cooldown`) stays the documented default; this file
 * is the explicit choice a user made in the Settings page, and it wins over
 * the config exactly like `promptCacheTtl` does for the Claude cache TTL. An
 * unset value means "follow the config", so a profile that only edits YAML
 * never has a second source of truth to reconcile.
 */
import { readFileSync } from 'node:fs'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'

/** The persisted shape; kept tiny so a hand-edited file stays valid. */
interface Stored {
  cooldown?: boolean
}

/** Persisted pool-cooldown override, published only after the atomic save. */
export class PoolCooldown {
  private current: boolean | undefined
  private writes: Promise<void> = Promise.resolve()

  constructor(private readonly path = dshHomePath('plugins', 'subscriptions', 'pool-cooldown.json')) {
    try {
      const raw: unknown = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''))
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('expected an object')
      const { cooldown } = raw as Stored
      if (cooldown !== undefined && typeof cooldown !== 'boolean') throw new Error('cooldown must be a boolean')
      this.current = cooldown
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error(`Cannot read pool cooldown at ${path}`, { cause: error })
    }
  }

  /** The explicit override, or `undefined` to follow `pool.cooldown`. */
  get(): boolean | undefined {
    return this.current
  }

  set(cooldown: boolean): Promise<void> {
    const run = this.writes.then(async () => {
      await mkdir(dirname(this.path), { recursive: true })
      const temporary = `${this.path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
      try {
        await writeFile(temporary, JSON.stringify({ cooldown } satisfies Stored, null, 2), { mode: 0o600 })
        await rename(temporary, this.path)
      } finally {
        await rm(temporary, { force: true })
      }
      this.current = cooldown
    })
    this.writes = run.catch(() => undefined)
    return run
  }
}

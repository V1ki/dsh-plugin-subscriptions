import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PoolCooldown } from '../src/pool-cooldown.js'

test('the pool-cooldown override persists, clears on removal, and rejects a malformed value', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pool-cooldown-'))
  try {
    const path = join(dir, 'pool-cooldown.json')
    const store = new PoolCooldown(path)
    assert.equal(store.get(), undefined, 'no file means "follow the config"')
    await store.set(false)
    assert.equal(store.get(), false)
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { cooldown: false })
    assert.equal(new PoolCooldown(path).get(), false, 'a reload keeps the explicit choice')
    await store.set(true)
    assert.equal(new PoolCooldown(path).get(), true)
    await writeFile(path, '\uFEFF{"cooldown":false}')
    assert.equal(new PoolCooldown(path).get(), false, 'a BOM is tolerated')
    await writeFile(path, '{"cooldown":"off"}')
    assert.throws(() => new PoolCooldown(path), /Cannot read pool cooldown/)
    await rm(path)
    assert.equal(new PoolCooldown(path).get(), undefined, 'removing the override restores the config on restart')
  } finally { await rm(dir, { recursive: true, force: true }) }
})

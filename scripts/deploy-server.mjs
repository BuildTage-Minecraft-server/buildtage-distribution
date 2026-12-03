import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { accessSync, appendFileSync, closeSync, constants, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const root = resolve(process.env.ROOT ?? process.cwd())
const serverId = process.env.SERVER_ID || 'CBO-1.20.1'
const container = process.env.CBO_CONTAINER || 'CBO'
const stopTimeout = Number(process.env.CBO_STOP_TIMEOUT || 120)
const startTimeout = Number(process.env.CBO_START_TIMEOUT || 600)
const keepBackups = Number(process.env.CBO_KEEP_BACKUPS || 5)
const dryRun = process.env.DRY_RUN === 'true'
const restartMessage = 'Сервер перезапускается для обновления. Подождите 2-3 минуты и зайдите снова.'
const serverDir = join(root, 'servers', serverId)
const manifestName = '.deploy-manifest.json'
const synced = ['config', 'tacz']
const backupName = '.deploy-backup'

function fail(message) {
    console.error(`error: ${message}`)
    process.exit(1)
}

function run(args) {
    const result = spawnSync('docker', args, { encoding: 'utf8' })
    if (result.error) {
        fail(`docker is not available: ${result.error.message}`)
    }
    return result
}

function docker(...args) {
    const result = run(args)
    if (result.status !== 0) {
        fail(`docker ${args[0]} failed: ${result.stderr.trim()}`)
    }
    return result.stdout
}

function inspect() {
    return JSON.parse(docker('inspect', container))[0]
}

function jars(dir) {
    const found = new Map()
    if (!existsSync(dir)) {
        return found
    }
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith('.jar')) {
            found.set(entry.name, join(dir, entry.name))
        }
    }
    return found
}

function tree(dir, accept = () => true) {
    const found = new Map()
    const walk = (relative) => {
        for (const entry of readdirSync(join(dir, relative), { withFileTypes: true })) {
            const path = relative ? `${relative}/${entry.name}` : entry.name
            if (entry.isDirectory()) {
                walk(path)
            } else if (entry.isFile() && accept(path)) {
                found.set(path, join(dir, path))
            }
        }
    }
    if (existsSync(dir)) {
        walk('')
    }
    return found
}

function digest(path) {
    return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function hashed(files) {
    const result = new Map()
    for (const [name, path] of files) {
        result.set(name, { path, hash: digest(path) })
    }
    return result
}

function exclusions() {
    const path = join(serverDir, 'server', 'exclude.txt')
    const lines = existsSync(path) ? readFileSync(path, 'utf8').split('\n') : []
    const matchers = lines
        .map(line => line.trim())
        .filter(line => line !== '' && !line.startsWith('#'))
        .map(line => new RegExp(`^${line.split('*').map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'i'))
    return key => matchers.some(matcher => matcher.test(key))
}

function wantedState() {
    const skip = exclusions()
    const excluded = []
    const keep = (kind, files) => new Map([...files].filter(([name]) => {
        if (skip(`${kind}/${name}`)) {
            excluded.push(`${kind}/${name}`)
            return false
        }
        return true
    }))

    const mods = new Map([
        ...jars(join(serverDir, 'forgemods', 'required')),
        ...jars(join(serverDir, 'server', 'mods'))
    ])
    const config = new Map([
        ...tree(join(serverDir, 'files', 'config'), path => !path.endsWith('-client.toml')),
        ...tree(join(serverDir, 'server', 'config'))
    ])
    const tacz = new Map([
        ...tree(join(serverDir, 'files', 'tacz')),
        ...tree(join(serverDir, 'server', 'tacz'))
    ])
    return { mods: hashed(keep('mods', mods)), config: hashed(keep('config', config)), tacz: hashed(keep('tacz', tacz)), excluded }
}

function readManifest(dataDir, kind) {
    try {
        return new Map(Object.entries(JSON.parse(readFileSync(join(dataDir, manifestName), 'utf8'))[kind]))
    } catch {
        return new Map()
    }
}

function plan(wanted, dirs) {
    const live = hashed(jars(dirs.mods))
    const mods = []
    const files = []

    for (const [name, item] of wanted.mods) {
        if (!live.has(name)) {
            mods.push({ kind: 'mods', action: 'added', name, source: item.path })
        } else if (live.get(name).hash !== item.hash) {
            mods.push({ kind: 'mods', action: 'updated', name, source: item.path })
        }
    }
    for (const name of live.keys()) {
        if (!wanted.mods.has(name)) {
            mods.push({ kind: 'mods', action: 'removed', name })
        }
    }
    for (const kind of synced) {
        const previous = readManifest(dirs.data, kind)
        for (const [name, item] of wanted[kind]) {
            if (!previous.has(name)) {
                const target = join(dirs[kind], name)
                if (!existsSync(target) || digest(target) !== item.hash) {
                    files.push({ kind, action: 'added', name, source: item.path })
                }
            } else if (previous.get(name) !== item.hash) {
                files.push({ kind, action: 'updated', name, source: item.path })
            }
        }
    }

    const byName = (a, b) => a.name.localeCompare(b.name)
    const byKind = (a, b) => a.kind.localeCompare(b.kind) || byName(a, b)
    return [...mods.sort(byName), ...files.sort(byKind)]
}

function report(changes) {
    const lines = changes.map(change => `${change.action.padEnd(8)} ${change.kind}/${change.name}`)
    console.log(`server: ${changes.length} changes`)
    console.log(lines.join('\n'))
    if (process.env.GITHUB_STEP_SUMMARY) {
        appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### ${container}\n\n\`\`\`\n${lines.join('\n')}\n\`\`\`\n`)
    }
}

function preflight(changes, dirs) {
    const denied = new Set()
    const check = (path, mode) => {
        try {
            accessSync(path, mode)
        } catch {
            denied.add(path)
        }
    }

    check(dirs.data, constants.W_OK)
    for (const path of [join(dirs.data, backupName), join(dirs.data, manifestName)]) {
        if (existsSync(path)) {
            check(path, constants.R_OK | constants.W_OK)
        }
    }
    for (const change of changes) {
        const target = join(dirs[change.kind], change.name)
        let parent = dirname(target)
        while (!existsSync(parent)) {
            parent = dirname(parent)
        }
        check(parent, constants.W_OK)
        if (change.kind !== 'mods' && existsSync(target)) {
            check(target, constants.R_OK | constants.W_OK)
        }
        if (change.kind === 'mods' && existsSync(join(dirs.runtimeMods, change.name))) {
            check(dirs.runtimeMods, constants.W_OK)
        }
    }

    if (denied.size > 0) {
        fail(`this user has no write access to:\n${[...denied].map(path => `  ${path}`).join('\n')}`)
    }
}

function move(from, to) {
    try {
        renameSync(from, to)
    } catch (error) {
        if (error.code !== 'EXDEV') {
            throw error
        }
        copyFileSync(from, to)
        rmSync(from)
    }
}

function apply(changes, wanted, dirs) {
    const backupRoot = join(dirs.data, backupName)
    const backup = join(backupRoot, new Date().toISOString().replace(/[:.]/g, '-'))

    const save = (kind, name) => {
        const target = join(dirs[kind], name)
        if (!existsSync(target)) {
            return
        }
        const saved = join(backup, kind, name)
        mkdirSync(dirname(saved), { recursive: true })
        if (kind === 'mods') {
            move(target, saved)
        } else {
            copyFileSync(target, saved)
        }
    }
    const put = (kind, name, source) => {
        const target = join(dirs[kind], name)
        mkdirSync(dirname(target), { recursive: true })
        copyFileSync(source, target)
    }

    for (const change of changes) {
        save(change.kind, change.name)
        if (change.action !== 'removed') {
            put(change.kind, change.name, change.source)
        }
        if (change.kind === 'mods' && dirs.mods !== dirs.runtimeMods) {
            rmSync(join(dirs.runtimeMods, change.name), { force: true })
        }
    }

    const manifest = Object.fromEntries(synced.map(kind => [kind, Object.fromEntries([...wanted[kind]].map(([name, item]) => [name, item.hash]))]))
    writeFileSync(join(dirs.data, manifestName), `${JSON.stringify(manifest, null, 2)}\n`)

    if (existsSync(backupRoot)) {
        for (const name of readdirSync(backupRoot).sort().reverse().slice(keepBackups)) {
            rmSync(join(backupRoot, name), { recursive: true, force: true })
        }
    }
}

function sendCommand(command) {
    for (const tool of ['rcon-cli', 'mc-send-to-console']) {
        if (run(['exec', container, tool, command]).status === 0) {
            return true
        }
    }
    return false
}

async function kickPlayers() {
    if (!sendCommand(`kick @a ${restartMessage}`)) {
        console.log('server: could not send the restart message to players, neither rcon-cli nor mc-send-to-console worked in the container')
        return
    }
    console.log('server: players were kicked with the restart message')
    await new Promise(resolve => setTimeout(resolve, 3000))
}

function stopServer() {
    console.log(`server: stopping ${container}`)
    docker('stop', '--time', String(stopTimeout), container)
}

let startedAt = ''

function startServer() {
    console.log(`server: starting ${container}`)
    startedAt = new Date().toISOString()
    docker('start', container)
}

function lastMixins() {
    const path = join(dirs.data, 'logs', 'debug.log')
    if (!existsSync(path)) {
        return []
    }
    const size = statSync(path).size
    const length = Math.min(size, 64 * 1024 * 1024)
    const buffer = Buffer.alloc(length)
    const file = openSync(path, 'r')
    readSync(file, buffer, 0, length, size - length)
    closeSync(file)
    const lines = buffer.toString('utf8').split('\n')
    const failure = lines.findIndex(line => /MixinTransformerError|ClassMetadataNotFoundException|Mixin apply failed|InvalidMixinException|Critical injection failure/.test(line))
    return lines.slice(0, failure === -1 ? lines.length : failure).filter(line => line.includes('Mixing ')).slice(-3)
}

function printLogs() {
    const logs = run(['logs', '--since', startedAt, container])
    const lines = `${logs.stdout}${logs.stderr}`.split('\n')
    const errors = lines.filter(line => /\/(ERROR|FATAL)\]|Caused by|Exception|Error:|MixinTransformerError|Mixin apply failed|Critical injection|has failed to load/.test(line) && !/^\s+at /.test(line))
    const shown = (errors.length > 0 ? errors : lines.slice(-50)).slice(0, 60)
    console.error(shown.map(line => line.slice(0, 300)).join('\n'))
    const mixins = errors.some(line => line.includes('Mixin')) ? lastMixins() : []
    if (mixins.length > 0) {
        console.error('server: the last mixins applied before the failure, the failing one is the last:')
        console.error(mixins.map(line => line.slice(0, 300)).join('\n'))
    }
    console.error(`server: the full log is in ${join(dirs.data, 'logs', 'latest.log')}`)
}

async function waitUntilHealthy() {
    const baseline = inspect().RestartCount ?? 0
    const deadline = Date.now() + startTimeout * 1000
    let crashed = false
    while (Date.now() < deadline) {
        const info = inspect()
        const { State } = info
        if (State.Status === 'running' && (!State.Health || State.Health.Status === 'healthy')) {
            return
        }
        if ((info.RestartCount ?? 0) > baseline || !['running', 'restarting', 'created'].includes(State.Status)) {
            crashed = true
            break
        }
        await new Promise(resolve => setTimeout(resolve, 5000))
    }
    printLogs()
    if (crashed) {
        run(['stop', '--time', '30', container])
        fail(`${container} crashed during startup and was stopped`)
    }
    fail(`${container} did not become healthy within ${startTimeout} seconds`)
}

if (!existsSync(serverDir)) {
    fail(`${serverDir} does not exist`)
}

const mounts = inspect().Mounts
const mountSource = destination => mounts.find(mount => mount.Destination === destination)?.Source
const dataDir = process.env.CBO_DATA_DIR || mountSource('/data')
if (!dataDir || !existsSync(dataDir)) {
    fail(`the data directory of ${container} was not found or is not accessible, set CBO_DATA_DIR`)
}

const dirs = {
    data: dataDir,
    mods: process.env.CBO_MODS_DIR || mountSource('/mods') || join(dataDir, 'mods'),
    config: join(dataDir, 'config'),
    tacz: join(dataDir, 'tacz'),
    runtimeMods: join(dataDir, 'mods')
}

const wanted = wantedState()
if (wanted.excluded.length > 0) {
    console.log(`server: ${wanted.excluded.length} excluded by exclude.txt`)
    console.log(wanted.excluded.sort().map(key => `excluded ${key}`).join('\n'))
}
if (wanted.mods.size === 0) {
    fail(`no mods found for ${serverId}, refusing to empty the server`)
}

const changes = plan(wanted, dirs)
if (changes.length === 0) {
    console.log(`server: ${container} is up to date`)
    process.exit(0)
}

report(changes)
preflight(changes, dirs)

if (dryRun) {
    console.log('server: dry run, nothing was changed')
    process.exit(0)
}

await kickPlayers()
stopServer()
try {
    apply(changes, wanted, dirs)
} catch (error) {
    fail(`the sync failed and ${container} was left stopped: ${error.message}`)
}
startServer()
await waitUntilHealthy()
console.log(`server: ${container} is healthy`)

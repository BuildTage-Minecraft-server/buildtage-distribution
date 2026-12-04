import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { inflateRawSync } from 'node:zlib'

const root = resolve(process.env.ROOT ?? process.cwd())
const serversDir = join(root, 'servers')
const mirrorDir = join(root, 'cache', 'cef', 'java-cef-builds')
const upstream = (process.env.CEF_UPSTREAM_URL || 'https://mcef-download.cinemamod.com').replace(/\/+$/, '')
const baseUrl = process.env.BASE_URL
const forcedCommit = process.env.CEF_COMMIT?.trim()
const defaultPlatforms = 'windows_amd64,windows_arm64,linux_amd64,linux_arm64,macos_amd64,macos_arm64'
const platforms = (process.env.CEF_PLATFORMS?.trim() || defaultPlatforms).split(',').map(item => item.trim()).filter(Boolean)
const modDirs = ['forgemods/required', 'forgemods/optionalon', 'forgemods/optionaloff', 'files/mods']
const endSignature = 0x06054b50
const entrySignature = 0x02014b50
const localSignature = 0x04034b50
const attempts = 3

function fail(message) {
    console.error(`error: ${message}`)
    process.exit(1)
}

function readEntry(path, name) {
    const file = openSync(path, 'r')
    try {
        const total = fstatSync(file).size
        const length = Math.min(total, 22 + 0xffff)
        const tail = Buffer.alloc(length)
        readSync(file, tail, 0, length, total - length)
        let end = length - 22
        while (end >= 0 && tail.readUInt32LE(end) !== endSignature) {
            end--
        }
        if (end < 0) {
            fail(`${relative(root, path)} is not a valid zip archive`)
        }
        const directorySize = tail.readUInt32LE(end + 12)
        const directoryOffset = tail.readUInt32LE(end + 16)
        if (directorySize === 0xffffffff || directoryOffset === 0xffffffff) {
            fail(`${relative(root, path)} uses zip64, which this script cannot read`)
        }
        const directory = Buffer.alloc(directorySize)
        readSync(file, directory, 0, directorySize, directoryOffset)
        let offset = 0
        while (offset + 46 <= directorySize && directory.readUInt32LE(offset) === entrySignature) {
            const method = directory.readUInt16LE(offset + 10)
            const compressedSize = directory.readUInt32LE(offset + 20)
            const nameLength = directory.readUInt16LE(offset + 28)
            const extraLength = directory.readUInt16LE(offset + 30)
            const commentLength = directory.readUInt16LE(offset + 32)
            const localOffset = directory.readUInt32LE(offset + 42)
            if (directory.toString('utf8', offset + 46, offset + 46 + nameLength) === name) {
                const header = Buffer.alloc(30)
                readSync(file, header, 0, 30, localOffset)
                if (header.readUInt32LE(0) !== localSignature) {
                    fail(`${relative(root, path)} has a damaged entry for ${name}`)
                }
                const start = localOffset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28)
                const data = Buffer.alloc(compressedSize)
                readSync(file, data, 0, compressedSize, start)
                if (method === 0) {
                    return data
                }
                if (method === 8) {
                    return inflateRawSync(data)
                }
                fail(`${relative(root, path)} stores ${name} with an unsupported method ${method}`)
            }
            offset += 46 + nameLength + extraLength + commentLength
        }
        return null
    } finally {
        closeSync(file)
    }
}

function manifestCommit(path) {
    const manifest = readEntry(path, 'META-INF/MANIFEST.MF')
    if (!manifest) {
        return null
    }
    const text = manifest.toString('utf8').replace(/\r?\n /g, '')
    return /^java-cef-commit:\s*(\S+)\s*$/im.exec(text)?.[1] ?? null
}

function findMods() {
    const found = []
    if (!existsSync(serversDir)) {
        return found
    }
    for (const server of readdirSync(serversDir, { withFileTypes: true })) {
        if (!server.isDirectory()) {
            continue
        }
        for (const dir of modDirs) {
            const folder = join(serversDir, server.name, dir)
            if (!existsSync(folder)) {
                continue
            }
            for (const entry of readdirSync(folder, { withFileTypes: true })) {
                if (entry.isFile() && /^mcef.*\.jar$/i.test(entry.name)) {
                    found.push({ server: server.name, path: join(folder, entry.name) })
                }
            }
        }
    }
    return found
}

function escapeValue(value) {
    return value.replace(/[\\:=#!]/g, char => `\\${char}`)
}

function sleep(ms) {
    return new Promise(resolvePromise => setTimeout(resolvePromise, ms))
}

async function request(url) {
    const response = await fetch(url, { headers: { 'User-Agent': 'buildtage-distribution' } })
    if (response.status === 404) {
        response.body?.cancel()
        return null
    }
    if (!response.ok || !response.body) {
        response.body?.cancel()
        throw new Error(`status ${response.status}`)
    }
    return response
}

async function retry(label, task) {
    for (let attempt = 1; ; attempt++) {
        try {
            return await task()
        } catch (error) {
            if (attempt >= attempts) {
                fail(`${label} failed: ${error.message}`)
            }
            console.warn(`warning: ${label} failed (${error.message}), attempt ${attempt} of ${attempts}`)
            await sleep(attempt * 2000)
        }
    }
}

async function digest(path) {
    const hash = createHash('sha256')
    await pipeline(createReadStream(path), hash)
    return hash.digest('hex')
}

async function cached(archive, checksum) {
    if (!existsSync(archive) || !existsSync(checksum)) {
        return false
    }
    return await digest(archive) === readFileSync(checksum, 'utf8').trim()
}

async function publishedHash(url) {
    const response = await request(url)
    if (!response) {
        return null
    }
    const tokens = new Set((await response.text()).match(/\b[0-9a-fA-F]{64}\b/g)?.map(item => item.toLowerCase()) ?? [])
    if (tokens.size !== 1) {
        throw new Error(`expected exactly one SHA-256 value in ${url}, found ${tokens.size}`)
    }
    return [...tokens][0]
}

async function fetchArchive(url, target) {
    const response = await request(url)
    if (!response) {
        throw new Error(`${url} does not exist`)
    }
    await pipeline(Readable.fromWeb(response.body), createWriteStream(target))
}

async function mirror(commit, platform) {
    const folder = join(mirrorDir, commit)
    const archive = join(folder, `${platform}.tar.gz`)
    const checksum = `${archive}.sha256`
    const part = `${archive}.part`
    const base = `${upstream}/java-cef-builds/${commit}/${platform}.tar.gz`

    if (await cached(archive, checksum)) {
        console.log(`cef ${commit.slice(0, 7)} ${platform}: cached`)
        return true
    }

    const expected = await retry(`checksum of ${platform}`, () => publishedHash(`${base}.sha256`))
    if (!expected) {
        console.warn(`warning: ${platform} is not published for ${commit.slice(0, 7)} upstream, skipping`)
        return false
    }

    mkdirSync(folder, { recursive: true })
    console.log(`cef ${commit.slice(0, 7)} ${platform}: downloading ${base}`)
    await retry(`download of ${platform}`, async () => {
        await fetchArchive(base, part)
        const actual = await digest(part)
        if (actual !== expected) {
            rmSync(part, { force: true })
            throw new Error(`SHA-256 mismatch, expected ${expected} but got ${actual}`)
        }
    })
    renameSync(part, archive)
    writeFileSync(checksum, `${expected}\n`)
    console.log(`cef ${commit.slice(0, 7)} ${platform}: ${(statSync(archive).size / 1024 / 1024).toFixed(1)} MiB`)
    return true
}

if (!baseUrl) {
    fail('BASE_URL is not set')
}
if (platforms.length === 0) {
    fail('CEF_PLATFORMS is empty')
}

const mods = findMods()
if (mods.length === 0) {
    rmSync(join(root, 'cache', 'cef'), { recursive: true, force: true })
    console.log('cef: no MCEF jar found, nothing to mirror')
    process.exit(0)
}

const targets = new Map()
for (const mod of mods) {
    const commit = forcedCommit || manifestCommit(mod.path)
    if (!commit) {
        fail(`${relative(root, mod.path)} has no java-cef-commit in its manifest, set CEF_COMMIT to the commit that MCEF logs at startup`)
    }
    if (!/^[0-9a-f]{7,40}$/i.test(commit)) {
        fail(`${commit} is not a valid commit hash`)
    }
    targets.set(mod.server, commit.toLowerCase())
}

const commits = new Set(targets.values())
mkdirSync(mirrorDir, { recursive: true })
for (const entry of readdirSync(mirrorDir, { withFileTypes: true })) {
    if (!commits.has(entry.name)) {
        rmSync(join(mirrorDir, entry.name), { recursive: true, force: true })
    }
}

for (const commit of commits) {
    let mirrored = 0
    for (const platform of platforms) {
        if (await mirror(commit, platform)) {
            mirrored++
        }
    }
    if (mirrored === 0) {
        fail(`none of ${platforms.join(', ')} is published for ${commit} at ${upstream}`)
    }
    const wanted = new Set(platforms.flatMap(platform => [`${platform}.tar.gz`, `${platform}.tar.gz.sha256`]))
    for (const entry of readdirSync(join(mirrorDir, commit))) {
        if (!wanted.has(entry)) {
            rmSync(join(mirrorDir, commit, entry), { recursive: true, force: true })
        }
    }
}

const host = baseUrl.replace(/\/+$/, '')
for (const server of targets.keys()) {
    const target = join(serversDir, server, 'files', 'config', 'mcef', 'mcef.properties')
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, ['use-cache=true', 'skip-download=false', `download-mirror=${escapeValue(host)}`, 'user-agent=null', ''].join('\n'))
    console.log(`cef: ${relative(root, target)} points to ${host}`)
}

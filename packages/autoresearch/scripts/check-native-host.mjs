import { mkdtemp, mkdir, writeFile, readFile, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const dshPackage = process.argv[2]
if (!dshPackage) throw new Error('Usage: node scripts/check-native-host.mjs <absolute-dsh-package.json>')
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const home = await mkdtemp(join(tmpdir(), 'autoresearch-host-check-'))
const profile = join(home, 'profiles', 'web')
await mkdir(join(profile, 'node_modules', '@athena'), { recursive: true })
await symlink(root, join(profile, 'node_modules', '@athena', 'autoresearch'), 'junction')
await symlink(resolve(root, '../autoresearch-web'), join(profile, 'node_modules', '@athena', 'autoresearch-web'), 'junction')
await writeFile(join(profile, 'package.json'), JSON.stringify({ name: 'autoresearch-host-check', private: true, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'], patchReload: 'startup' } } }))
await writeFile(join(profile, 'cordis.yml'), '[]\n')
const probe = join(home, 'probe.mjs')
await writeFile(probe, `import { writeFile } from 'node:fs/promises'
export const inject = ['agentPresets', 'sessionController', 'webServer']
export function apply(ctx) {
  const timer = setTimeout(async () => {
    try {
      const presets = await ctx.agentPresets.list()
      const preset = presets.find(entry => entry.id === 'auto-research')
      if (!preset || preset.broken) throw new Error('Preset unavailable: ' + JSON.stringify(preset))
      const session = await ctx.sessionController.create({ cwd: ${JSON.stringify(home)}, agentPreset: 'auto-research' })
      await writeFile(${JSON.stringify(join(home, 'result.json'))}, JSON.stringify({ preset: preset.id, session, modelRequests: 0 }))
      process.exit(0)
    } catch (error) { console.error(error); process.exit(1) }
  }, 8000)
  ctx.on('dispose', () => clearTimeout(timer))
}
`)
await writeFile(join(profile, 'cordis.patch.yml'), `- insert:\n    - id: autoresearch-web\n      name: '@athena/autoresearch-web'\n    - id: release-probe\n      name: '${pathToFileURL(probe).href}'\n- id: webserver\n  config:\n    host: '127.0.0.1'\n    port: 0\n- id: open-in-app\n  disabled: true\n`)
const env = { ...process.env, DSH_HOME: home }
const install = spawnSync(process.execPath, [join(root, 'scripts/install-dsh-plugin.mjs'), 'web', '--dsh-package', resolve(dshPackage)], { env, encoding: 'utf8', timeout: 60000 })
await writeFile(join(home, 'install.log'), (install.stdout ?? '') + (install.stderr ?? ''))
if (install.status !== 0) throw new Error(`Isolated installer failed. Logs: ${home}`)
const result = spawnSync(process.execPath, [join(dirname(resolve(dshPackage)), 'lib/bin.js'), '--profile', 'web', '--no-open'], { cwd: home, env, encoding: 'utf8', timeout: 60000, windowsHide: true })
await writeFile(join(home, 'host.log'), (result.stdout ?? '') + (result.stderr ?? ''))
console.log(`Isolated host logs: ${home}`)
if (result.status !== 0) {
  console.error((result.stdout ?? '') + (result.stderr ?? ''))
  throw new Error(`Host check failed: ${result.error?.message ?? result.status}`)
}
console.log(await readFile(join(home, 'result.json'), 'utf8'))

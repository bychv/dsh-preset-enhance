/** npm run release -- 0.3.8-rc.3 [--sandbox <node_modules>] [--publish] */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, existsSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';

const repo = 'bychv/dsh-preset-enhance';
const registry = 'https://registry.npmjs.org';
const packages = ['packages/display-regex', '.'];
// Keep Git's repository-relative, forward-slash paths on every platform.
const manifests = ['packages/display-regex/package.json', 'package.json', 'packages/bundle/package.json'];
const read = (file: string) => readFileSync(file, 'utf8');
const sha = (bytes: Uint8Array) => createHash('sha512').update(bytes).digest('base64');
function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

function run(bin: string, args: string[], interactive = false) {
  // npm_execpath runs the same npm CLI on Windows without cmd.exe or shell interpolation.
  const npm = bin === 'npm';
  const result = spawnSync(npm ? process.execPath : bin, npm ? [process.env.npm_execpath!, ...args] : args, {
    encoding: 'utf8', stdio: interactive ? 'inherit' : 'pipe', maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const tail = [result.stdout, result.stderr].filter(Boolean).join('\n').trim().split('\n').slice(-24);
    throw new Error(bin + ' ' + args[0] + ' 失败\n' + tail.join('\n'));
  }
  return result.stdout?.trim() ?? '';
}
const git = (...args: string[]) => run('git', ['-c', 'core.safecrlf=false', ...args]);
const gh = (...args: string[]) => run('gh', [...args, '--repo', repo]);
const npm = (...args: string[]) => run('npm', args);
const auth = (...args: string[]) => run('npm', [...args, '--registry', registry], true);

type Release = { tagName: string; publishedAt: string; isDraft: boolean };
export function baseline(releases: Release[], tag: string) {
  return releases.filter(r => !r.isDraft && r.tagName !== tag &&
    (!tag.includes('-rc.') || /-rc\.\d+$/.test(r.tagName)))
    .sort((a, b) => b.publishedAt.localeCompare(a.publishedAt))[0]?.tagName;
}

export function channelFor(version: string) {
  const match = /^\d+\.\d+\.\d+-(rc|alpha)\.\d+$/.exec(version);
  check(match, '请指定 RC 或 alpha 版本，例如 npm run release -- 0.3.8-rc.3');
  return match[1] === 'rc' ? 'next' : 'alpha';
}

function versionFiles(version: string) {
  const changes = new Map<string, string>();
  const old = JSON.parse(read('package.json')).version;
  for (const file of manifests) {
    const source = read(file);
    const pkg = JSON.parse(source);
    check(pkg.version === old, file + ' 版本不一致');
    pkg.version = version;
    for (const name of ['dsh-preset-enhance', 'dsh-preset-display-regex']) {
      if (pkg.dependencies?.[name]) pkg.dependencies[name] = version;
    }
    const newline = source.includes('\r\n') ? '\r\n' : '\n';
    const next = (JSON.stringify(pkg, null, 2) + '\n').replaceAll('\n', newline);
    if (next !== source) changes.set(file, next);
  }
  const doc = read('README.md');
  const updated = doc.replace('**' + old + '**', '**' + version + '**');
  if (doc !== updated) changes.set('README.md', updated);
  return changes;
}

type Archive = { name: string; filename: string; integrity: string; files: {path:string}[] };
function pack(dir: string, dest: string, version: string): Archive {
  const tracked = new Set(git('ls-files', '-z').split('\0'));
  const args = ['pack', resolve(dir), '--ignore-scripts', '--json', '--pack-destination', dest];
  const [preview] = JSON.parse(npm(...args, '--dry-run'));
  const [pkg]: Archive[] = JSON.parse(npm(...args));
  const expected = dir === '.' ? 'dsh-preset-enhance' : 'dsh-preset-display-regex';
  const manifest = JSON.parse(read(join(dir, 'package.json')));
  check(pkg.name === expected && manifest.version === version && preview.integrity === pkg.integrity,
    expected + ' 版本或打包内容不一致');
  if (dir === '.') check(manifest.dependencies['dsh-preset-display-regex'] === version, '正文包依赖版本错误');
  for (const {path} of pkg.files) {
    const relative = dir === '.' ? path : dir + '/' + path;
    check(tracked.has(relative) && !/(^|\/)(sample|docs-private|tests|\.agents|\.env[^/]*|\.test-data|node_modules)(\/|$)|\.(tgz|pem|key)$/i.test(path),
      '禁止打包 ' + relative);
  }
  check('sha512-' + sha(readFileSync(join(dest, pkg.filename))) === pkg.integrity, '本地归档校验失败');
  console.log(pkg.filename, pkg.files.length + ' 个文件');
  return pkg;
}

async function metadata(name: string) {
  const res = await fetch(registry + '/' + name + '?t=' + Date.now(), { signal: AbortSignal.timeout(20000) });
  check(res.ok, name + ' 查询失败 HTTP ' + res.status);
  return res.json() as Promise<{versions: Record<string, {dist:{integrity:string;tarball:string}}>;'dist-tags':Record<string,string>}>;
}

async function publish(pkg: Omit<Archive, 'files'>, dir: string, version: string, channel: string) {
  const file = join(dir, pkg.filename);
  const pending = file + '.pending';
  let meta = await metadata(pkg.name);
  if (!meta.versions[version] && !existsSync(pending)) {
    try { npm('whoami', '--registry', registry); }
    catch { auth('login', '--auth-type=web'); }
    auth('publish', file, '--tag', channel, '--access', 'public', '--ignore-scripts', '--loglevel', 'error');
    writeFileSync(pending, pkg.integrity);
  }
  const until = Date.now() + 600000;
  if (!meta.versions[version]) console.log(pkg.name + ' 等待 npm 索引更新…');
  while (!meta.versions[version]) {
    check(Date.now() < until, 'npm 仍在处理，稍后重跑原命令继续校验');
    await delay(10000);
    meta = await metadata(pkg.name);
  }
  const dist = meta.versions[version].dist;
  check(dist.integrity === pkg.integrity, pkg.name + ' 同版本已存在且校验和不同');
  const response = await fetch(dist.tarball, { signal: AbortSignal.timeout(60000) });
  check(response.ok && 'sha512-' + sha(new Uint8Array(await response.arrayBuffer())) === pkg.integrity, 'npm 下载校验失败');
  check(meta['dist-tags'][channel] === version, pkg.name + ' 已发布，请检查 ' + channel + ' 标签');
  if (existsSync(pending)) unlinkSync(pending);
  console.log(pkg.name, '下载校验通过', channel, version, 'latest', meta['dist-tags'].latest);
}

async function main() {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    publish: { type: 'boolean' }, sandbox: { type: 'string' }, notes: { type: 'string' },
  } });
  const version = positionals[0] ?? '';
  const channel = channelFor(version);
  check(positionals.length === 1 && process.env.npm_execpath, '请通过 npm run release -- <版本> 运行');
  const tag = 'v' + version;
  const branch = git('branch', '--show-current');
  const dir = resolve('.test-data', 'release', tag);
  const notes = values.notes ?? join(dir, 'notes.md');
  const releases: Release[] = JSON.parse(gh('release', 'list', '--limit', '100', '--json', 'tagName,publishedAt,isDraft'));
  const existing = releases.find(r => r.tagName === tag);
  check(!existing || values.publish, '目标版本已有 GitHub Release，请使用新版本预检。续发请在对应提交运行 --publish');
  const base = baseline(releases, tag);
  const head = git('rev-parse', 'HEAD');
  check(base && !existing?.isDraft, '未找到更新基线或目标已有草稿，请先核对 GitHub');
  const remoteTag = () => git('ls-remote', '--tags', 'origin', 'refs/tags/' + tag).split(/\s/)[0];
  console.log(branch, base + ' → ' + tag, 'npm ' + channel);
  mkdirSync(dir, {recursive:true});
  if (!existing) {
    const baseSha = git('ls-remote', '--tags', 'origin', 'refs/tags/' + base, 'refs/tags/' + base + '^{}').split('\n').at(-1)?.split(/\s/)[0];
    check(baseSha, 'origin 缺少基线标签 ' + base);
    const range = baseSha + '..HEAD';
    writeFileSync(join(dir, 'changes.txt'), git('diff', '--stat', range) + '\n\n' + git('log', '--oneline', range) + '\n');
    console.log('更新范围见', join(dir, 'changes.txt'));
  }
  if (values.publish) {
    check(branch && /^https:\/\/github\.com\/bychv\/dsh-preset-enhance(\.git)?$|^git@github\.com:bychv\/dsh-preset-enhance(\.git)?$/.test(git('remote','get-url','--push','origin')), '请核对当前分支和 origin');
    check(/@users\.noreply\.github\.com$/i.test(git('config', 'user.email')), '请使用 GitHub no-reply 邮箱');
    check(!git('diff','--name-only','HEAD') && !git('diff','--cached','--name-only'), '请先提交已跟踪文件的变更');
    check(existing ? remoteTag() === head : !remoteTag(), '目标标签与当前提交不一致，请检查远端');
    if (!existing) check(existsSync(notes) && read(notes).trim(), '请先写中文更新记录 ' + notes);
  }

  if (existing && values.publish) {
    check(JSON.parse(read('package.json')).version === version, '当前版本与目标标签不一致');
    return publishAssets(tag, version, channel, dir);
  }
  const changes = versionFiles(version);
  const backups = new Map<string,string>();
  let archives: Archive[];
  try {
    for (const [file, content] of changes) {
      backups.set(file, read(file));
      writeFileSync(file, content);
    }
    const report = npm('run', 'verify');
    console.log(report.split('\n').filter(line => /^(ℹ |# )(tests|pass|fail|skipped) /.test(line)).join(' '));
    if (values.sandbox) console.log(run(process.execPath, ['scripts/runtime-check.mjs', values.sandbox]));
    archives = packages.map(pkg => pack(pkg, dir, version));
    if (!values.publish) {
      console.log('预检完成，归档位于', dir, '更新记录路径', notes);
      return;
    }
    const extra = git('diff','--name-only','HEAD').split('\n').filter(file => file && !changes.has(file));
    check(!extra.length, '构建产生了额外变更，请先检查 ' + extra.join(', '));
    if (changes.size) {
      git('commit', '-m', 'chore: 发布 ' + version, '--', ...changes.keys());
      backups.clear();
    }
  } finally {
    for (const [file, original] of backups) writeFileSync(file, original);
  }

  const footer = '**完整变更** [' + base + '...' + tag + '](https://github.com/' + repo + '/compare/' + base + '...' + tag + ')';
  const body = join(dir, 'release.md');
  writeFileSync(body, read(notes).trim() + '\n\n' + footer + '\n');
  git('push', 'origin', 'HEAD:refs/heads/' + branch);
  gh('release','create', tag, ...archives.map(pkg => join(dir, pkg.filename)), '--prerelease',
    '--target',git('rev-parse','HEAD'),'--title',tag,'--notes-file',body);
  await publishAssets(tag, version, channel, dir);
}

async function publishAssets(tag: string, version: string, channel: string, dir: string) {
  const release = JSON.parse(run('gh', ['api', 'repos/' + repo + '/releases/tags/' + tag]));
  const remote = git('ls-remote', '--tags', 'origin', 'refs/tags/' + tag).split(/\s/)[0];
  check(release.prerelease && !release.draft && release.body && remote === git('rev-parse','HEAD'), 'GitHub 发布状态或提交错误');
  const archives = ['dsh-preset-display-regex', 'dsh-preset-enhance'].map(name => {
    const filename = name + '-' + version + '.tgz';
    const file = join(dir, filename);
    const asset = release.assets.find((a: {name:string}) => a.name === filename);
    check(asset?.digest, 'GitHub 附件缺失 ' + filename);
    if (!existsSync(file)) gh('release', 'download', tag, '--pattern', filename, '--dir', dir);
    const bytes = readFileSync(file);
    check(asset.digest === 'sha256:' + createHash('sha256').update(bytes).digest('hex'), 'GitHub 附件与本地不一致 ' + filename);
    return { name, filename, integrity: 'sha512-' + sha(bytes) };
  });
  console.log(release.html_url);
  for (const pkg of archives) await publish(pkg, dir, version, channel);
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}

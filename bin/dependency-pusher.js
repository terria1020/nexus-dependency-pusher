#!/usr/bin/env node

import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const TOOL_ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(TOOL_ROOT, 'public');
const MANIFEST_FILE = 'manifest.json';
const SHA_FILE = 'SHA256SUMS';
const STATE_FILE = 'state.json';
const SKIP_MAVEN_SUFFIXES = [
  '.sha1',
  '.md5',
  '.lastUpdated',
  '_remote.repositories',
];

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      args._.push(token);
      continue;
    }
    const [rawKey, inlineValue] = token.slice(2).split('=', 2);
    const key = rawKey.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
    const next = argv[i + 1];
    if (inlineValue !== undefined) {
      args[key] = inlineValue;
    } else if (next && !next.startsWith('--')) {
      args[key] = next;
      i += 1;
    } else {
      args[key] = true;
    }
  }
  return args;
}

function usage() {
  console.log(`Dependency Pusher

Usage:
  node bin/dependency-pusher.js stage --ecosystem npm --project /path/project --out staging
  node bin/dependency-pusher.js stage --ecosystem maven --project /path/project --out staging --phase verify
  node bin/dependency-pusher.js stage --ecosystem maven --project /path/project --out staging --goals "clean package -Dmaven.test.skip=true"
  node bin/dependency-pusher.js stage --ecosystem maven --out staging --skip-build
  node bin/dependency-pusher.js verify --staging staging/npm
  node bin/dependency-pusher.js pack --staging staging/npm --out bundle.tar
  node bin/dependency-pusher.js publish --staging staging/npm --nexus-url http://nexus:8081 --repo npm-hosted
  node bin/dependency-pusher.js publish --bundle bundle.tar --nexus-url http://nexus:8081 --repo npm-hosted
  node bin/dependency-pusher.js ui --port 4877

Nexus credentials are read from NEXUS_USERNAME/NEXUS_PASSWORD or --username/--password.
Use --json to emit NDJSON events for scripts and the local UI.`);
}

function emit(args, event) {
  const payload = {
    time: new Date().toISOString(),
    ...event,
  };
  if (args.json) {
    process.stdout.write(`${JSON.stringify(payload)}\n`);
    return;
  }
  const count = payload.totalBytes
    ? ` ${payload.currentBytes ?? 0}/${payload.totalBytes} bytes`
    : payload.total ? ` ${payload.current ?? 0}/${payload.total}` : '';
  const item = payload.item ? ` ${payload.item}` : '';
  console.log(`[${payload.phase}] ${payload.status}${count}${item}`);
}

async function ensureDir(dir) {
  await fs.mkdir(dir, { recursive: true });
}

async function pathExists(target) {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

async function readJson(file) {
  return JSON.parse(await fs.readFile(file, 'utf8'));
}

async function writeJson(file, value) {
  await fs.writeFile(file, `${JSON.stringify(value, null, 2)}\n`);
}

async function sha256(file) {
  const hash = createHash('sha256');
  await new Promise((resolve, reject) => {
    createReadStream(file)
      .on('data', (chunk) => hash.update(chunk))
      .on('error', reject)
      .on('end', resolve);
  });
  return hash.digest('hex');
}

async function fileSize(file) {
  return (await fs.stat(file)).size;
}

function run(command, commandArgs, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, commandArgs, {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      stdio: (options.quiet || options.onStdout || options.onStderr) ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    });
    let stdout = '';
    let stderr = '';
    if (child.stdout) child.stdout.on('data', (chunk) => {
      const text = chunk.toString();
      stdout += text;
      if (options.onStdout) options.onStdout(text);
    });
    if (child.stderr) child.stderr.on('data', (chunk) => {
      const text = chunk.toString();
      stderr += text;
      if (options.onStderr) options.onStderr(text);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`${command} ${commandArgs.join(' ')} exited with ${code}\n${stderr}`));
    });
  });
}

async function runWithLogEvents(command, commandArgs, options, args, phase) {
  let lastLine = '';
  let lastEmittedAt = 0;
  const emitLine = (status, line, force = false) => {
    const trimmed = line.replace(/\r/g, '').trim();
    if (!trimmed) return;
    lastLine = trimmed;
    const now = Date.now();
    if (!force && now - lastEmittedAt < 500) return;
    lastEmittedAt = now;
    emit(args, { phase, status, item: trimmed.slice(0, 500) });
  };
  const consume = (status, text) => {
    for (const line of text.split(/\n/)) {
      if (
        /\[ERROR\]|\[WARNING\]|\[INFO\]|Downloading|Downloaded|BUILD|Total time|Reactor Summary/i.test(line)
      ) {
        emitLine(status, line);
      }
    }
  };
  const heartbeat = setInterval(() => {
    emit(args, {
      phase,
      status: 'running',
      item: lastLine || `${command} ${commandArgs.join(' ')}`,
    });
  }, 5000);
  try {
    await run(command, commandArgs, {
      ...options,
      quiet: true,
      onStdout: (text) => consume('maven-log', text),
      onStderr: (text) => consume('maven-log', text),
    });
  } finally {
    clearInterval(heartbeat);
  }
}

function manifestSkeleton(ecosystem, projectRoot) {
  return {
    schemaVersion: 1,
    ecosystem,
    projectRoot,
    createdAt: new Date().toISOString(),
    entries: [],
  };
}

async function writeManifest(stagingDir, manifest, eventsArgs) {
  await writeJson(path.join(stagingDir, MANIFEST_FILE), manifest);
  const shaLines = manifest.entries
    .map((entry) => `${entry.sha256}  ${entry.file}`)
    .join('\n');
  await fs.writeFile(path.join(stagingDir, SHA_FILE), `${shaLines}\n`);
  emit(eventsArgs, {
    phase: 'stage',
    status: 'manifest-written',
    total: manifest.entries.length,
    current: manifest.entries.length,
    item: path.join(stagingDir, MANIFEST_FILE),
  });
}

function getPackageNameFromLockPath(lockPath, info) {
  if (info.name) return info.name;
  const marker = 'node_modules/';
  const markerIndex = lockPath.lastIndexOf(marker);
  if (markerIndex < 0) return null;
  const rest = lockPath.slice(markerIndex + marker.length);
  if (rest.startsWith('@')) {
    const [scope, name] = rest.split('/');
    return scope && name ? `${scope}/${name}` : null;
  }
  return rest.split('/')[0] || null;
}

function npmTarballName(packageName, version) {
  const normalized = packageName.startsWith('@')
    ? packageName.slice(1).replace('/', '-')
    : packageName;
  return `${normalized}-${version}.tgz`;
}

function integrityToCachePath(cacheDir, integrity) {
  const [algorithm, digest] = integrity.split('-', 2);
  if (algorithm !== 'sha512' || !digest) {
    throw new Error(`Unsupported npm integrity: ${integrity}`);
  }
  const hex = Buffer.from(digest, 'base64').toString('hex');
  return path.join(cacheDir, '_cacache', 'content-v2', 'sha512', hex.slice(0, 2), hex.slice(2, 4), hex.slice(4));
}

async function verifyNpmIntegrity(file, integrity) {
  const [algorithm, digest] = integrity.split('-', 2);
  if (!algorithm || !digest) throw new Error(`Invalid npm integrity: ${integrity}`);
  const hash = createHash(algorithm);
  await new Promise((resolve, reject) => {
    createReadStream(file)
      .on('data', (chunk) => hash.update(chunk))
      .on('error', reject)
      .on('end', resolve);
  });
  const actual = `${algorithm}-${hash.digest('base64')}`;
  if (actual !== integrity) {
    throw new Error(`npm integrity mismatch for ${file}`);
  }
}

function resolveNpmTarballUrl(info) {
  if (!info.resolved) return null;
  if (/^https?:\/\//.test(info.resolved)) return info.resolved;
  if (info.resolved.startsWith('/')) return `https://registry.npmjs.org${info.resolved}`;
  return new URL(info.resolved, 'https://registry.npmjs.org/').toString();
}

async function downloadFile(url, target) {
  await ensureDir(path.dirname(target));
  const transport = url.startsWith('https:') ? https : http;
  await new Promise((resolve, reject) => {
    const request = transport.get(url, (response) => {
      if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
        response.resume();
        downloadFile(new URL(response.headers.location, url).toString(), target).then(resolve, reject);
        return;
      }
      if (response.statusCode !== 200) {
        response.resume();
        reject(new Error(`HTTP ${response.statusCode} while downloading ${url}`));
        return;
      }
      const output = createWriteStream(target);
      response.pipe(output);
      output.on('finish', () => output.close(resolve));
      output.on('error', reject);
    });
    request.on('error', reject);
  });
}

async function stageNpm(args) {
  const projectRoot = path.resolve(args.project || process.cwd());
  const stagingDir = path.resolve(args.out || path.join(projectRoot, 'staging', 'npm'));
  const artifactsDir = path.join(stagingDir, 'artifacts');
  const cacheDir = path.resolve(args.cache || path.join(stagingDir, '.npm-cache'));
  const lockFile = path.join(projectRoot, 'package-lock.json');
  if (!(await pathExists(lockFile))) {
    throw new Error(`package-lock.json not found: ${lockFile}`);
  }

  await ensureDir(artifactsDir);
  emit(args, { phase: 'resolve', status: 'npm-ci', item: projectRoot });
  await run('npm', ['ci', '--ignore-scripts', '--include=optional', '--cache', cacheDir], {
    cwd: projectRoot,
  });

  const lock = await readJson(lockFile);
  const packages = Object.entries(lock.packages || {})
    .filter(([lockPath, info]) => lockPath && info.version && info.integrity);
  const manifest = manifestSkeleton('npm', projectRoot);

  for (let index = 0; index < packages.length; index += 1) {
    const [lockPath, info] = packages[index];
    const packageName = getPackageNameFromLockPath(lockPath, info);
    if (!packageName) continue;
    const source = integrityToCachePath(cacheDir, info.integrity);
    const relativeFile = path.join('artifacts', npmTarballName(packageName, info.version));
    const target = path.join(stagingDir, relativeFile);
    if (await pathExists(source)) {
      await fs.copyFile(source, target);
    } else {
      const tarballUrl = resolveNpmTarballUrl(info);
      if (!tarballUrl) {
        throw new Error(`npm cache content not found and lock has no tarball URL for ${packageName}@${info.version}: ${source}`);
      }
      emit(args, {
        phase: 'stage',
        status: 'download',
        total: packages.length,
        current: index + 1,
        item: `${packageName}@${info.version}`,
      });
      await downloadFile(tarballUrl, target);
      await verifyNpmIntegrity(target, info.integrity);
    }
    const entry = {
      ecosystem: 'npm',
      coordinates: `${packageName}@${info.version}`,
      packageName,
      version: info.version,
      file: relativeFile,
      packaging: 'tgz',
      integrity: info.integrity,
      sha256: await sha256(target),
      size: await fileSize(target),
      source: lockPath,
      stagedAt: new Date().toISOString(),
      publishedAt: null,
    };
    manifest.entries.push(entry);
    emit(args, {
      phase: 'stage',
      status: 'harvested',
      total: packages.length,
      current: index + 1,
      item: entry.coordinates,
    });
  }

  await writeManifest(stagingDir, manifest, args);
}

function isMavenSkippable(name) {
  return SKIP_MAVEN_SUFFIXES.some((suffix) => name.endsWith(suffix));
}

async function walkFiles(root) {
  const result = [];
  async function walk(dir) {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else result.push(full);
    }
  }
  await walk(root);
  return result;
}

async function directorySize(root) {
  let total = 0;
  const files = await walkFiles(root);
  for (const file of files) {
    total += await fileSize(file);
  }
  return total;
}

async function runWithOutputProgress(command, commandArgs, outputFile, totalBytes, args, eventBase) {
  await fs.rm(outputFile, { force: true });
  let done = false;
  const timer = setInterval(async () => {
    if (done) return;
    const currentBytes = await pathExists(outputFile) ? await fileSize(outputFile) : 0;
    emit(args, {
      ...eventBase,
      status: 'writing',
      currentBytes,
      totalBytes,
    });
  }, 500);
  try {
    await run(command, commandArgs);
  } finally {
    done = true;
    clearInterval(timer);
  }
  const currentBytes = await fileSize(outputFile);
  emit(args, {
    ...eventBase,
    status: 'written',
    currentBytes,
    totalBytes: Math.max(totalBytes, currentBytes),
  });
}

async function readExistingManifest(stagingDir) {
  const manifestPath = path.join(stagingDir, MANIFEST_FILE);
  if (await pathExists(manifestPath)) return readJson(manifestPath);
  return null;
}

function parseMavenArtifact(repoRoot, artifactPath) {
  const relative = path.relative(repoRoot, artifactPath);
  const parts = relative.split(path.sep);
  if (parts.length < 4) return null;
  const fileName = parts.at(-1);
  if (fileName.startsWith('.')) return null;
  if (isMavenSkippable(fileName) || fileName.startsWith('maven-metadata')) return null;
  const version = parts.at(-2);
  const artifactId = parts.at(-3);
  const groupId = parts.slice(0, -3).join('.');
  const extension = fileName.includes('.') ? fileName.split('.').at(-1) : '';
  if (!groupId || !artifactId || !version || !extension) return null;
  const base = `${artifactId}-${version}`;
  const stem = fileName.slice(0, -(extension.length + 1));
  const classifier = stem.startsWith(`${base}-`) ? stem.slice(base.length + 1) : null;
  return {
    groupId,
    artifactId,
    version,
    packaging: extension,
    classifier,
    coordinates: `${groupId}:${artifactId}:${extension}${classifier ? `:${classifier}` : ''}:${version}`,
    file: relative,
  };
}

async function harvestMavenRepository(args, stagingDir, repoDir, projectRoot) {
  if (!(await pathExists(repoDir))) {
    throw new Error(`Maven repository directory not found: ${repoDir}`);
  }
  const existing = await readExistingManifest(stagingDir);
  const publishedByCoordinate = new Map(
    (existing?.entries || []).map((entry) => [entry.coordinates, entry.publishedAt || null]),
  );
  const files = (await walkFiles(repoDir)).filter((file) => parseMavenArtifact(repoDir, file));
  if (files.length === 0) {
    throw new Error(`No Maven artifacts found under ${repoDir}`);
  }
  const manifest = manifestSkeleton('maven', projectRoot);
  for (let index = 0; index < files.length; index += 1) {
    const file = files[index];
    const parsed = parseMavenArtifact(repoDir, file);
    const entry = {
      ecosystem: 'maven',
      ...parsed,
      file: path.join('repository', parsed.file),
      sha256: await sha256(file),
      size: await fileSize(file),
      source: 'maven.repo.local',
      stagedAt: new Date().toISOString(),
      publishedAt: publishedByCoordinate.get(parsed.coordinates) || null,
    };
    manifest.entries.push(entry);
    emit(args, {
      phase: 'stage',
      status: 'harvested',
      total: files.length,
      current: index + 1,
      item: entry.coordinates,
    });
  }
  await writeManifest(stagingDir, manifest, args);
}

async function stageMaven(args) {
  const projectRoot = path.resolve(args.project || process.cwd());
  const stagingDir = path.resolve(args.out || path.join(projectRoot, 'staging', 'maven'));
  const repoDir = path.join(stagingDir, 'repository');
  const phase = args.phase || 'verify';
  const goals = args.goals ? String(args.goals).split(/\s+/).filter(Boolean) : ['clean', phase];
  const mavenCommand = args.mavenCommand || 'mvn';
  const profiles = args.profiles ? ['-P', args.profiles] : [];
  await ensureDir(repoDir);

  if (args.skipBuild) {
    emit(args, { phase: 'resolve', status: 'skip-build', item: repoDir });
  } else {
    emit(args, { phase: 'resolve', status: 'maven-build', item: `${mavenCommand} ${goals.join(' ')}` });
    await runWithLogEvents(
      mavenCommand,
      [`-Dmaven.repo.local=${repoDir}`, ...profiles, ...goals],
      { cwd: projectRoot },
      args,
      'resolve',
    );
  }

  await harvestMavenRepository(args, stagingDir, repoDir, projectRoot);
}

async function verifyStaging(args) {
  const stagingDir = path.resolve(args.staging || args._[1] || process.cwd());
  const manifestPath = path.join(stagingDir, MANIFEST_FILE);
  if (!(await pathExists(manifestPath))) {
    const repoDir = path.join(stagingDir, 'repository');
    const recovery = await pathExists(repoDir)
      ? ` Run: node bin/dependency-pusher.js stage --ecosystem maven --out ${stagingDir} --skip-build`
      : '';
    throw new Error(`manifest.json not found: ${manifestPath}.${recovery}`);
  }
  const manifest = await readJson(manifestPath);
  for (let index = 0; index < manifest.entries.length; index += 1) {
    const entry = manifest.entries[index];
    const file = path.join(stagingDir, entry.file);
    const actual = await sha256(file);
    if (actual !== entry.sha256) {
      throw new Error(`checksum mismatch: ${entry.file}`);
    }
    emit(args, {
      phase: 'verify',
      status: 'ok',
      total: manifest.entries.length,
      current: index + 1,
      item: entry.coordinates,
    });
  }
  emit(args, { phase: 'verify', status: 'pass', total: manifest.entries.length, current: manifest.entries.length });
}

async function packStaging(args) {
  const stagingDir = path.resolve(args.staging || process.cwd());
  const out = path.resolve(args.out || `${path.basename(stagingDir)}.tar`);
  await verifyStaging({ ...args, staging: stagingDir });
  emit(args, { phase: 'pack', status: 'tar', item: out });
  const totalBytes = await directorySize(stagingDir);
  await runWithOutputProgress(
    'tar',
    ['-cf', out, '-C', path.dirname(stagingDir), path.basename(stagingDir)],
    out,
    totalBytes,
    args,
    { phase: 'pack', item: out },
  );
  const digest = await sha256(out);
  await fs.writeFile(`${out}.sha256`, `${digest}  ${path.basename(out)}\n`);
  emit(args, { phase: 'pack', status: 'done', item: `${out}.sha256` });
}

async function findStagingRoot(root) {
  const directManifest = path.join(root, MANIFEST_FILE);
  if (await pathExists(directManifest)) return root;
  const entries = await fs.readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const candidate = path.join(root, entry.name);
    if (await pathExists(path.join(candidate, MANIFEST_FILE))) return candidate;
  }
  throw new Error(`manifest.json not found after extracting bundle: ${root}`);
}

async function extractBundle(args) {
  const bundle = path.resolve(args.bundle);
  if (!(await pathExists(bundle))) throw new Error(`bundle not found: ${bundle}`);
  const extractBase = path.resolve(args.extractDir || path.join(os.tmpdir(), `dependency-pusher-${Date.now()}`));
  await ensureDir(extractBase);
  emit(args, { phase: 'extract', status: 'tar', item: bundle });
  await run('tar', ['-xf', bundle, '-C', extractBase]);
  const stagingRoot = await findStagingRoot(extractBase);
  emit(args, { phase: 'extract', status: 'done', item: stagingRoot });
  return stagingRoot;
}

async function loadState(stagingDir) {
  const file = path.join(stagingDir, STATE_FILE);
  if (await pathExists(file)) return readJson(file);
  return { published: {} };
}

async function saveState(stagingDir, state) {
  await writeJson(path.join(stagingDir, STATE_FILE), state);
}

function authHeader(args) {
  const username = args.username || process.env.NEXUS_USERNAME;
  const password = args.password || process.env.NEXUS_PASSWORD;
  if (!username || !password) return null;
  return `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
}

function multipartFieldPart(boundary, name, value) {
  return Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
  );
}

function multipartFileHeader(boundary, file) {
  return Buffer.from(
    `--${boundary}\r\n`
    + `Content-Disposition: form-data; name="${file.field}"; filename="${file.filename}"\r\n`
    + `Content-Type: ${file.contentType || 'application/octet-stream'}\r\n\r\n`,
  );
}

async function multipartPost(url, fields, files, auth, progress) {
  const boundary = `----dependency-pusher-${randomUUID()}`;
  const parts = [];
  for (const [key, value] of Object.entries(fields)) {
    if (value !== null && value !== undefined && value !== '') {
      parts.push({ type: 'buffer', buffer: multipartFieldPart(boundary, key, String(value)) });
    }
  }
  for (const file of files) {
    parts.push({ type: 'buffer', buffer: multipartFileHeader(boundary, file) });
    parts.push({ type: 'file', file, size: await fileSize(file.path) });
    parts.push({ type: 'buffer', buffer: Buffer.from('\r\n') });
  }
  parts.push({ type: 'buffer', buffer: Buffer.from(`--${boundary}--\r\n`) });

  const totalBytes = parts.reduce((sum, part) => sum + (part.size || part.buffer?.length || 0), 0);
  let currentBytes = 0;
  const report = (force = false) => {
    if (!progress) return;
    progress({ currentBytes, totalBytes, force });
  };

  const target = new URL(url);
  const transport = target.protocol === 'https:' ? https : http;
  await new Promise((resolve, reject) => {
    const request = transport.request({
      method: 'POST',
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port,
      path: `${target.pathname}${target.search}`,
      headers: {
        ...(auth ? { Authorization: auth } : {}),
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        'Content-Length': totalBytes,
      },
    }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { body += chunk; });
      response.on('end', () => {
        if (response.statusCode >= 200 && response.statusCode < 300) resolve();
        else reject(new Error(`HTTP ${response.statusCode}: ${body.slice(0, 300)}`));
      });
    });
    request.on('error', reject);

    async function writeBuffer(buffer) {
      await new Promise((resolveWrite, rejectWrite) => {
        request.write(buffer, (error) => {
          if (error) rejectWrite(error);
          else resolveWrite();
        });
      });
      currentBytes += buffer.length;
      report();
    }

    async function writeFile(file) {
      await new Promise((resolveFile, rejectFile) => {
        const stream = createReadStream(file.path);
        stream.on('data', (chunk) => {
          currentBytes += chunk.length;
          report();
        });
        stream.on('error', rejectFile);
        request.on('error', rejectFile);
        stream.pipe(request, { end: false });
        stream.on('end', resolveFile);
      });
    }

    (async () => {
      try {
        report(true);
        for (const part of parts) {
          if (part.type === 'buffer') await writeBuffer(part.buffer);
          else await writeFile(part.file);
        }
        report(true);
        request.end();
      } catch (error) {
        request.destroy(error);
        reject(error);
      }
    })();
  });
}

async function publishEntry(args, manifest, entry, progress) {
  const nexusUrl = String(args.nexusUrl || '').replace(/\/$/, '');
  const repo = args.repo;
  if (!nexusUrl || !repo) throw new Error('--nexus-url and --repo are required');
  const url = `${nexusUrl}/service/rest/v1/components?repository=${encodeURIComponent(repo)}`;
  const filePath = path.join(path.resolve(args.staging), entry.file);
  const auth = authHeader(args);

  if (manifest.ecosystem === 'npm') {
    await multipartPost(url, {}, [{
      field: 'npm.asset',
      path: filePath,
      filename: path.basename(filePath),
      contentType: 'application/x-compressed',
    }], auth, progress);
    return;
  }

  await multipartPost(url, {
    'maven2.groupId': entry.groupId,
    'maven2.artifactId': entry.artifactId,
    'maven2.version': entry.version,
    'maven2.packaging': entry.packaging,
    'maven2.asset1.extension': entry.packaging,
    'maven2.asset1.classifier': entry.classifier,
  }, [{
    field: 'maven2.asset1',
    path: filePath,
    filename: path.basename(filePath),
    contentType: 'application/octet-stream',
  }], auth, progress);
}

async function publishStaging(args) {
  const stagingDir = args.bundle
    ? await extractBundle(args)
    : path.resolve(args.staging || process.cwd());
  args.staging = stagingDir;
  const manifestPath = path.join(stagingDir, MANIFEST_FILE);
  const manifest = await readJson(manifestPath);
  const state = await loadState(stagingDir);
  let success = 0;
  let skipped = 0;
  let failed = 0;

  await verifyStaging({ ...args, staging: stagingDir });
  for (let index = 0; index < manifest.entries.length; index += 1) {
    const entry = manifest.entries[index];
    if (state.published[entry.coordinates] || entry.publishedAt) {
      skipped += 1;
      emit(args, {
        phase: 'publish',
        status: 'skipped',
        total: manifest.entries.length,
        current: index + 1,
        item: entry.coordinates,
      });
      continue;
    }
    try {
      let lastProgressAt = 0;
      await publishEntry(args, manifest, entry, ({ currentBytes, totalBytes, force }) => {
        const now = Date.now();
        if (!force && now - lastProgressAt < 300) return;
        lastProgressAt = now;
        emit(args, {
          phase: 'publish',
          status: 'uploading',
          total: manifest.entries.length,
          current: index + 1,
          currentBytes,
          totalBytes,
          item: entry.coordinates,
        });
      });
      entry.publishedAt = new Date().toISOString();
      state.published[entry.coordinates] = entry.publishedAt;
      success += 1;
      await writeJson(manifestPath, manifest);
      await saveState(stagingDir, state);
      emit(args, {
        phase: 'publish',
        status: 'uploaded',
        total: manifest.entries.length,
        current: index + 1,
        item: entry.coordinates,
      });
    } catch (error) {
      failed += 1;
      emit(args, {
        phase: 'publish',
        status: 'failed',
        total: manifest.entries.length,
        current: index + 1,
        item: `${entry.coordinates}: ${error.message}`,
      });
      if (!args.continueOnError) throw error;
    }
  }
  emit(args, { phase: 'publish', status: `done success=${success} skipped=${skipped} failed=${failed}` });
}

function contentType(file) {
  if (file.endsWith('.html')) return 'text/html; charset=utf-8';
  if (file.endsWith('.css')) return 'text/css; charset=utf-8';
  if (file.endsWith('.js')) return 'application/javascript; charset=utf-8';
  return 'application/octet-stream';
}

async function serveUi(args) {
  const port = Number(args.port || 4877);
  const jobs = new Map();
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (req.method === 'POST' && url.pathname === '/jobs') {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk.toString();
        if (body.length > 1024 * 1024) req.destroy();
      });
      req.on('end', () => {
        try {
          const job = JSON.parse(body || '{}');
          if (!job.command || !Array.isArray(job.args)) {
            throw new Error('Invalid job payload');
          }
          const id = randomUUID();
          jobs.set(id, {
            command: job.command,
            args: job.args,
            env: {
              NEXUS_USERNAME: job.username || '',
              NEXUS_PASSWORD: job.password || '',
            },
            createdAt: Date.now(),
          });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id }));
        } catch (error) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: error.message }));
        }
      });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/events') {
      const jobId = url.searchParams.get('job');
      const job = jobs.get(jobId);
      if (!job) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Job not found');
        return;
      }
      jobs.delete(jobId);
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      const child = spawn(process.execPath, [__filename, job.command, '--json', ...job.args], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          ...Object.fromEntries(Object.entries(job.env).filter(([, value]) => value)),
        },
      });
      child.stdout.on('data', (chunk) => {
        for (const line of chunk.toString().split(/\r?\n/).filter(Boolean)) {
          res.write(`data: ${line}\n\n`);
        }
      });
      child.stderr.on('data', (chunk) => {
        res.write(`data: ${JSON.stringify({ phase: 'stderr', status: chunk.toString() })}\n\n`);
      });
      child.on('close', (code) => {
        res.write(`data: ${JSON.stringify({ phase: 'process', status: 'closed', code })}\n\n`);
        res.end();
      });
      req.on('close', () => child.kill());
      return;
    }

    const requested = url.pathname === '/' ? '/index.html' : url.pathname;
    const file = path.normalize(path.join(PUBLIC_DIR, requested));
    if (!file.startsWith(PUBLIC_DIR)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    try {
      const body = await fs.readFile(file);
      res.writeHead(200, { 'Content-Type': contentType(file) });
      res.end(body);
    } catch {
      res.writeHead(404);
      res.end('Not found');
    }
  });
  server.listen(port, () => {
    console.log(`Dependency Pusher UI: http://localhost:${port}`);
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const command = args._[0];
  try {
    if (!command || command === 'help' || args.help) {
      usage();
    } else if (command === 'stage') {
      if (args.ecosystem === 'npm') await stageNpm(args);
      else if (args.ecosystem === 'maven') await stageMaven(args);
      else throw new Error('--ecosystem must be npm or maven');
    } else if (command === 'verify') {
      await verifyStaging(args);
    } else if (command === 'pack') {
      await packStaging(args);
    } else if (command === 'publish') {
      await publishStaging(args);
    } else if (command === 'ui') {
      await serveUi(args);
    } else {
      throw new Error(`unknown command: ${command}`);
    }
  } catch (error) {
    emit(args, { phase: 'error', status: error.message });
    process.exitCode = 1;
  }
}

main();

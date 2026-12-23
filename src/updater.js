'use strict';

const fs = require('fs');
const path = require('path');
const { execFile, spawn } = require('child_process');

const GIT_TIMEOUT_MS = 30000;

function normalizeUpdateConfig(config) {
  const update = config && typeof config.update === 'object' && config.update || {};
  return { check: update.check !== false, auto: update.auto !== false };
}

function readUpdateConfig(stateDir) {
  let config = {};
  try { config = JSON.parse(fs.readFileSync(path.join(stateDir, 'config.json'), 'utf8')); } catch (e) {}
  return normalizeUpdateConfig(config);
}

function sanitizeText(value) {
  return String(value == null ? '' : value)
    .replace(/\x1b\[[0-?]*[ -\/]*[@-~]/g, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function decideUpdate(input) {
  const behind = Math.max(0, Number(input && input.behind) || 0);
  const dirty = Boolean(input && input.dirty);
  const ffPossible = Boolean(input && input.ffPossible);
  const ahead = Math.max(0, Number(input && input.ahead) || 0);
  const current = String(input && input.current || '');
  const latest = String(input && input.latest || '');
  const changed = Boolean(current && latest && current !== latest);
  const aheadOrDiverged = ahead > 0 || (changed && !ffPossible);
  let blocked;
  if (changed && dirty) blocked = 'dirty-tree';
  else if (aheadOrDiverged) blocked = 'diverged';
  return {
    behind,
    aheadOrDiverged,
    dirty,
    ffPossible,
    canApply: changed && behind > 0 && !dirty && ffPossible && ahead === 0,
    ...(blocked ? { blocked } : {}),
  };
}

function readStateFile(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch (e) { return {}; }
}

function writeStateFile(file, state) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(state, null, 2) + '\n');
    fs.renameSync(temp, file);
    return true;
  } catch (e) { return false; }
}

function defaultRunGit(repo, args, options) {
  return new Promise((resolve, reject) => {
    execFile('git', ['-C', repo].concat(args), {
      timeout: options && options.timeoutMs || GIT_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
      encoding: 'utf8',
    }, (error, stdout, stderr) => {
      if (error) {
        error.stderr = stderr;
        reject(error);
      } else resolve(stdout);
    });
  });
}

function defaultSpawnDeploy(repo, stateDir) {
  // The supervisor survives deploy.sh restarting this server, including failures after restart.
  const startedAt = readStateFile(path.join(stateDir, 'update-state.json')).updateStartedAt;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [__filename, '--deploy', repo, stateDir, String(startedAt)], {
      cwd: repo, detached: true, stdio: 'ignore',
    });
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}

function superviseDeploy(repo, stateDir, startedAt) {
  const file = path.join(stateDir, 'update-state.json');
  const initial = readStateFile(file);
  if (String(initial.updateStartedAt) !== startedAt) return;
  const running = { updateStartedAt: initial.updateStartedAt, deployPending: true, supervisorPid: process.pid };
  writeStateFile(path.join(stateDir, 'update-deploy-result.json'), running);
  writeStateFile(file, { ...initial, ...running });
  const finish = (exitCode, signal, error) => {
    const prior = readStateFile(file);
    if (String(prior.updateStartedAt) !== startedAt) return;
    const failed = exitCode !== 0;
    const result = {
      updateStartedAt: prior.updateStartedAt, deployPending: false, supervisorPid: null, exitCode,
      ...(failed ? {
        status: 'failed', error: sanitizeText(error && (error.code || error.message) || signal || `deploy.sh exited ${exitCode}`),
        lastUpdate: { status: 'failed', from: prior.from, to: prior.to, at: prior.updateStartedAt, exitCode },
      } : {}),
    };
    // A concurrent check cannot erase this completion receipt with its older snapshot.
    writeStateFile(path.join(stateDir, 'update-deploy-result.json'), result);
    const latest = readStateFile(file);
    if (String(latest.updateStartedAt) === startedAt) writeStateFile(file, { ...latest, ...result });
  };
  let log;
  try {
    const logFile = path.join(stateDir, 'update-deploy.log');
    try {
      if (fs.statSync(logFile).size > 1024 * 1024) {
        fs.chmodSync(logFile, 0o600);
        fs.renameSync(logFile, logFile + '.1');
      }
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    log = fs.openSync(logFile, 'a', 0o600);
    fs.fchmodSync(log, 0o600);
    const child = spawn(path.join(repo, 'deploy.sh'), [], {
      cwd: repo, stdio: ['ignore', log, log], env: { ...process.env, CK_MIRROR_DIR: stateDir },
    });
    child.once('error', error => finish(null, null, error));
    child.once('exit', (code, signal) => finish(code, signal));
  } catch (error) { finish(null, null, error); }
  finally { if (log !== undefined) fs.closeSync(log); }
}

class Updater {
  constructor(options) {
    options = options || {};
    this.stateDir = options.stateDir || process.env.COCKPIT_DIR || __dirname;
    this.file = path.join(this.stateDir, 'update-state.json');
    this.runGit = options.runGit || defaultRunGit;
    this.spawnDeploy = options.spawnDeploy || defaultSpawnDeploy;
    this.gitTimeoutMs = options.gitTimeoutMs || GIT_TIMEOUT_MS;
    this.now = options.now || (() => Date.now());
    this.bootAt = options.bootAt === undefined ? Date.now() : options.bootAt;
    this.auto = options.auto === undefined ? readUpdateConfig(this.stateDir).auto : Boolean(options.auto);
    this._queue = Promise.resolve();
  }

  readState() {
    const state = readStateFile(this.file);
    const result = readStateFile(path.join(this.stateDir, 'update-deploy-result.json'));
    return state.updateStartedAt !== undefined && state.updateStartedAt === result.updateStartedAt && state.status === 'started' ? { ...state, ...result } : state;
  }
  getState() { return this.readState(); }

  _write(state) {
    writeStateFile(this.file, state);
    return state;
  }

  _serialize(task) {
    const result = this._queue.then(task, task);
    this._queue = result.catch(() => {});
    return result;
  }

  _repo() {
    let raw;
    try { raw = fs.readFileSync(path.join(this.stateDir, '.repo-root'), 'utf8').trim(); } catch (e) { return ''; }
    if (!raw || raw.includes('\0')) return '';
    const repo = path.resolve(raw);
    try {
      if (!fs.statSync(repo).isDirectory() || !fs.existsSync(path.join(repo, '.git'))) return '';
    } catch (e) { return ''; }
    return repo;
  }

  async _git(repo, args) {
    const result = await this.runGit(repo, args, { timeoutMs: this.gitTimeoutMs });
    return String(result && result.stdout !== undefined ? result.stdout : result || '').trim();
  }

  async _upstream(repo) {
    try {
      const upstream = await this._git(repo, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
      if (upstream) return upstream;
    } catch (e) {}
    const branch = await this._git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']);
    if (!branch || branch === 'HEAD') throw new Error('current branch has no upstream');
    return `origin/${branch}`;
  }

  async _inspect(repo, fetchFirst) {
    if (fetchFirst) await this._git(repo, ['fetch', '--quiet', 'origin']);
    const upstream = await this._upstream(repo);
    const current = await this._git(repo, ['rev-parse', 'HEAD']);
    const latest = await this._git(repo, ['rev-parse', upstream]);
    const dirty = Boolean(await this._git(repo, ['status', '--porcelain']));
    let ffPossible = false;
    try {
      await this._git(repo, ['merge-base', '--is-ancestor', 'HEAD', upstream]);
      ffPossible = true;
    } catch (e) {
      if (!(e && (e.code === 1 || e.exitCode === 1))) throw e;
    }
    const behind = Number.parseInt(await this._git(repo, ['rev-list', '--count', `HEAD..${upstream}`]), 10) || 0;
    const ahead = Number.parseInt(await this._git(repo, ['rev-list', '--count', `${upstream}..HEAD`]), 10) || 0;
    let log = [];
    if (behind > 0) {
      const rawLog = await this._git(repo, ['log', '--oneline', '-5', `HEAD..${upstream}`]);
      log = rawLog.split(/\r?\n/).map(sanitizeText).filter(Boolean).slice(0, 5);
    }
    return { upstream, current, latest, dirty, ffPossible, behind, ahead, log };
  }

  // Resolve a prior in-flight update against reality. 'ok' requires the server process to have
  // restarted after the update began (deploy.sh restarts us) — HEAD alone can't distinguish
  // "pulled + redeployed" from "pulled, deploy died, old server still running".
  _reconcile(prior, currentHead) {
    if (!prior || prior.status !== 'started' || !prior.to) return prior && prior.lastUpdate;
    const at = Number(prior.updateStartedAt) || 0;
    if (prior.deployPending && Number.isInteger(prior.supervisorPid) && prior.supervisorPid > 0) {
      if (this.now() - at >= 2 * 60 * 60 * 1000) return { status: 'failed', from: prior.from, to: prior.to, at, exitCode: null };
      try { process.kill(prior.supervisorPid, 0); return prior.lastUpdate; }
      catch (error) { if (error.code === 'EPERM') return prior.lastUpdate; }
      return { status: 'failed', from: prior.from, to: prior.to, at, exitCode: null };
    }
    if (!prior.deployPending && currentHead === prior.to && this.bootAt > at) return { status: 'ok', from: prior.from, to: prior.to, at };
    if (this.now() - at > 10 * 60 * 1000) return { status: 'failed', from: prior.from, to: prior.to, at };
    return prior.lastUpdate;
  }

  _manualRecovery(failure, current) {
    if (this.bootAt <= failure.at || failure.to !== current) return failure;
    const receipt = path.join(this.stateDir, '.verified-commit');
    try {
      const at = fs.statSync(receipt).mtimeMs;
      if (at > failure.at && fs.readFileSync(receipt, 'utf8').trim() === current) {
        return { status: 'ok', from: failure.from, to: current, at };
      }
    } catch (_) {} // Earlier installations have no verification receipt.
    return failure;
  }

  check({ auto = this.auto } = {}) {
    return this._serialize(async () => {
      const repo = this._repo();
      if (!repo) return this._write({ status: 'no-repo' });
      try {
        const inspected = await this._inspect(repo, true);
        const prior = this.readState();
        delete prior.error;
        delete prior.blocked;
        const decision = decideUpdate(inspected);
        let lastUpdate = this._reconcile(prior, inspected.current);
        const stillStarted = prior.status === 'started' && lastUpdate === prior.lastUpdate;
        if (!stillStarted && lastUpdate?.status === 'failed') {
          if (lastUpdate.to !== inspected.current && inspected.current === inspected.latest) lastUpdate = undefined;
          else lastUpdate = this._manualRecovery(lastUpdate, inspected.current);
        }
        const failed = !stillStarted && lastUpdate?.status === 'failed';
        const state = this._write({
          ...(stillStarted || failed ? prior : {}),
          ...(failed ? { status: 'failed', deployPending: false, exitCode: lastUpdate.exitCode ?? null } : {}),
          ...(lastUpdate ? { lastUpdate } : {}),
          checkedAt: this.now(),
          behind: decision.behind,
          aheadOrDiverged: decision.aheadOrDiverged,
          dirty: decision.dirty,
          current: inspected.current,
          latest: inspected.latest,
          log: inspected.log,
          ffPossible: decision.ffPossible,
          ...(decision.blocked ? { blocked: decision.blocked } : {}),
        });
        // A retry deploys HEAD to itself. Don't loop if that restart also fails.
        const retry = failed && lastUpdate.from !== lastUpdate.to &&
          lastUpdate.to === inspected.current && inspected.current === inspected.latest && !decision.dirty;
        return auto && !stillStarted && (decision.canApply || retry) ? this._applyUpdate(repo) : state;
      } catch (e) {
        const prior = this.readState();
        return this._write({ ...prior, checkedAt: this.now(), status: ['started', 'failed'].includes(prior.status) ? prior.status : 'error',
          error: sanitizeText(e && (e.stderr || e.message) || e) || 'update check failed' });
      }
    });
  }

  applyUpdate() {
    return this._serialize(async () => {
      const repo = this._repo();
      if (!repo) return this._write({ status: 'no-repo', blocked: 'no-repo' });
      return this._applyUpdate(repo);
    });
  }

  async _applyUpdate(repo) {
    try {
      let prior = this.readState();
      if (prior.status === 'started' && prior.deployPending) {
        const lastUpdate = this._reconcile(prior, prior.current);
        if (lastUpdate === prior.lastUpdate) return prior;
        prior = this._write({ ...prior, status: 'failed', deployPending: false, lastUpdate, exitCode: lastUpdate.exitCode ?? null });
      }
      if (prior.status === 'failed' && Number.isInteger(prior.supervisorPid) && prior.supervisorPid > 0) {
        let alive = true;
        try { process.kill(prior.supervisorPid, 0); }
        catch (error) { if (error.code === 'ESRCH') alive = false; }
        // Refuse even an unverifiable PID: retry only once the old supervisor is gone.
        if (alive) return this._write({ ...prior, error: 'Previous deploy supervisor may still be alive; retry refused until it exits' });
      }
      const inspected = await this._inspect(repo, false);
      prior = this.readState();
      if (prior.status === 'started' && prior.deployPending && this._reconcile(prior, inspected.current) === prior.lastUpdate) return prior;
      const decision = decideUpdate(inspected);
      if (!decision.canApply) {
        const blocked = decision.blocked || 'up-to-date';
        // repo already pulled but the detached deploy died → allow a redeploy retry
        if (blocked === 'up-to-date' && !decision.dirty && prior.lastUpdate?.status === 'failed' &&
            prior.lastUpdate.to === inspected.current && inspected.current === inspected.latest) {
          const started = this._write({
            ...prior, status: 'started', updateStartedAt: Math.max(this.now(), (Number(prior.updateStartedAt) || 0) + 1), deployPending: true,
            blocked: undefined, error: undefined, exitCode: undefined, supervisorPid: undefined,
            from: inspected.current, to: inspected.current,
          });
          if (await this._git(repo, ['status', '--porcelain'])) throw new Error('working tree changed before retry');
          await this.spawnDeploy(repo, this.stateDir);
          return started;
        }
        return this._write({
          ...this.readState(), status: 'blocked', blocked,
          behind: decision.behind, aheadOrDiverged: decision.aheadOrDiverged,
          dirty: decision.dirty, current: inspected.current, latest: inspected.latest,
          log: inspected.log, ffPossible: decision.ffPossible,
        });
      }
      const started = this._write({
        ...prior, status: 'started', updateStartedAt: Math.max(this.now(), (Number(prior.updateStartedAt) || 0) + 1), deployPending: true,
        error: undefined, exitCode: undefined, supervisorPid: undefined,
        from: inspected.current, to: inspected.latest,
      });
      // final invariant immediately before the merge — the tree may have gone dirty since inspect
      if (await this._git(repo, ['status', '--porcelain'])) throw new Error('working tree changed during update — aborted before merge');
      // Fetch-free: deploy exactly the inspected commit, never one that landed after it was shown.
      await this._git(repo, ['merge', '--ff-only', inspected.latest]);
      await this.spawnDeploy(repo, this.stateDir);
      return started;
    } catch (e) {
      const failed = { ...this.readState() };
      delete failed.updateStartedAt;
      delete failed.from;
      delete failed.to;
      delete failed.deployPending;
      return this._write({ ...failed, status: 'error', error: sanitizeText(e && (e.stderr || e.message) || e) || 'update failed' });
    }
  }
}

module.exports = {
  GIT_TIMEOUT_MS,
  Updater,
  decideUpdate,
  normalizeUpdateConfig,
  readUpdateConfig,
  readStateFile,
  writeStateFile,
  sanitizeText,
  defaultRunGit,
};

if (require.main === module && process.argv[2] === '--deploy') {
  superviseDeploy(process.argv[3], process.argv[4], process.argv[5]);
}

import { logger } from '../../utils/logger.js';
import { BaseAgentHandler } from './BaseAgentHandler.js';
import { SSHConnection } from '../../models/SSHConnection.js';
import { retryOperation } from '../../utils/retryUtils.js';

/**
 * ServerMaintenanceAgent
 *
 * Monitors and maintains a target server via SSH.
 * Runs hourly via maintenance:heartbeat event.
 *
 * Safe operations (auto): disk/mem/cpu checks, journal cleanup, apt autoclean, tmp cleanup
 * Dangerous operations (approval required): apt upgrade, service restart, reboot, docker prune
 *
 * Alerts via Telegram only when issues are found.
 */
// sshd's default MaxSessions is 10 concurrent channels per connection (goliath
// runs the default). Every check shares ONE connection and runs in parallel, so
// stay well under it — the surplus opens are refused, not queued.
const SSH_MAX_CONCURRENT_CHANNELS = 4;

/**
 * *arr apps update themselves (UpdateMechanism BuiltIn, tarball in /opt), not
 * through apt. goliath also carries a stale `sonarr 3.0.10` dpkg record from the
 * old v3 install while v4/v5 runs from /opt/Sonarr, so dpkg is NOT the version.
 * Their API (key read from config.xml on the host) is the source of truth.
 */
const ARR_API_VERSION = { radarr: 'v3', sonarr: 'v3', lidarr: 'v1', readarr: 'v1', prowlarr: 'v1' };
const ARR_BACKUP_TIMEOUT_MS = 180000;
const ARR_UPDATE_TIMEOUT_MS = 600000;
const ARR_POLL_MS = 5000;

export class ServerMaintenanceAgent extends BaseAgentHandler {
  constructor(mainAgent, agentDoc) {
    super(mainAgent, agentDoc);
    // Bounded SSH exec-channel concurrency (see runSSHCommand).
    this._sshActiveChannels = 0;
    this._sshChannelWaiters = [];
    this.sshConnectionId = null;
    this.checkResults = {};
  }

  getDefaultConfig() {
    return {
      targetHost: process.env.MAINTENANCE_TARGET_HOST || 'localhost',
      targetUser: process.env.MAINTENANCE_TARGET_USER || 'root',
      hostname: process.env.MAINTENANCE_TARGET_HOSTNAME || 'server',
      checks: {
        disk: {
          enabled: true,
          warningThresholdPct: 80,
          criticalThresholdPct: 95,
          // Media drives (HDD1-6, MediaLibrary*) are expected to be nearly full.
          // Only alert if free space drops below minFreeGB (not percentage-based).
          mediaDrivePatterns: ['/media/HDD', '/media/ML'],
          mediaMinFreeGB: 20,
          // High-capacity drives that are expected to be mostly full — use a higher warning threshold
          highThresholdDrives: {
            '/media/NASMedia': { warningThresholdPct: 95 }
          },
          // Security drive: auto-run cleanup script when usage exceeds threshold
          securityDrive: {
            mount: '/media/Security',
            cleanupScript: '/media/Security/clear.sh',
            cleanupThresholdPct: 85
          }
        },
        memory: { enabled: true, warningThresholdPct: 85 },
        cpu: { enabled: true, warningLoadAvg: 4.0 },
        // Slowness the owner feels (2026-12-11: "slow as shit" while every snapshot read healthy). Stall time is read
        // from the kernel's cumulative pressure counters, so it covers the whole hour, not the moment of the check.
        performance: { enabled: true, ioStallWarnPct: 5, memStallWarnPct: 5, swapWarnPct: 90, jellyfinUrl: 'http://127.0.0.1:8096', jellyfinSlowMs: 2000, jellyfinLog: '/var/log/jellyfin' },
        services: { enabled: true, watch: ['sshd', 'smbd', 'docker'] },
        docker: { enabled: true },
        updates: { enabled: true },
        ntp: { enabled: true, maxDriftSec: 5 },
        uptime: { enabled: true },
        temperature: { enabled: true, warningTempC: 75 },
        // Every other check above passes on a host that is completely cut off from the
        // internet, because they only ever look at the machine itself. A VPN-only host
        // whose tunnel dies looks perfectly healthy locally while nothing can get out.
        vpn: {
          enabled: true,
          interface: 'tun0',
          expectedCountry: 'US',
          // Two enabled units racing two copies of the watchdog caused a past outage.
          watchdogProcess: 'netcheck.sh',
          expectedWatchdogCount: 1
        }
      },
      // Monitored application services — auto-restart on crash, skip if manually stopped
      monitoredServices: {
        enabled: true,
        apps: [
          // calibre systemd unit is broken (--daemonize causes exit code 1), check process instead
          { name: 'calibre', unit: 'calibre', checkMethod: 'process', processPattern: 'calibre-server', restartCmd: 'systemctl restart calibre', port: 8080 },
          { name: 'jellyfin', unit: 'jellyfin', checkMethod: 'systemd', port: 8096 },
          { name: 'radarr', unit: 'radarr', checkMethod: 'systemd', port: 7878 },
          { name: 'sonarr', unit: 'sonarr', checkMethod: 'systemd', port: 8989 },
          { name: 'lidarr', unit: 'lidarr', checkMethod: 'systemd', port: 8686 },
          { name: 'readarr', unit: 'readarr', checkMethod: 'systemd', port: 8787 },
          { name: 'prowlarr', unit: 'prowlarr', checkMethod: 'systemd', port: 9696 },
          { name: 'expressvpn', unit: 'expressvpn-service', checkMethod: 'systemd', statusCmd: 'expressvpnctl status 2>/dev/null || expressvpn status', altUnits: ['expressvpn'] },
          { name: 'transmission', unit: 'transmission-daemon', checkMethod: 'systemd', port: 9091, requiresVpn: true },
          { name: 'vsftpd', unit: 'vsftpd', checkMethod: 'systemd' }
        ]
      },
      autoCleanup: {
        journalctl: true,
        aptCache: true,
        tmpFiles: true,
        dockerPrune: false
      },
      // *arr apps update themselves, unattended, inside this local-time window: one
      // app per hourly run (an update can take 13 min of a 20-min session), each
      // behind its own built-in backup. Success is a silent notice, failure urgent.
      arrAutoUpdate: { enabled: true, windowStartHour: 3, windowEndHour: 7 },
      approvalRequired: ['apt_upgrade', 'service_restart', 'reboot', 'docker_prune', 'disk_cleanup_large']
    };
  }

  getDefaultState() {
    return {
      lastCheck: null,
      lastSuccessfulCheck: null,
      consecutiveFailures: 0,
      diskUsage: {},
      memoryUsage: {},
      pendingUpdates: 0,
      services: {},
      dockerContainers: [],
      alerts: [],
      pendingApprovals: [],
      lastCleanup: null,
      uptimeDays: 0,
      // Tracked per monitored app: { running, manuallyStopped, version, lastSeen, errors }
      monitoredApps: {},
      // Set on first successful check — records which apps were running at baseline
      baselineRecorded: false
    };
  }

  async initialize() {
    await super.initialize();

    // The heartbeat is Agenda `every('60 minutes')`, and lastRunAt is stamped a few ms after
    // each dispatch, so with the schema's default 60-min cooldown the next heartbeat lands at
    // 59:59.9 and is refused: the hourly check really ran every two hours (2026-11-03). Keep
    // the cooldown under the heartbeat; it still stops a manual run from doubling up.
    if (!(this.agentDoc.config?.cooldownMinutes < 60)) {
      const SubAgent = this.agentDoc.constructor;
      if (typeof SubAgent?.findByIdAndUpdate === 'function') {
        await SubAgent.findByIdAndUpdate(this.agentDoc._id, { $set: { 'config.cooldownMinutes': 55 } }).catch(() => {});
      }
      if (this.agentDoc.config) this.agentDoc.config.cooldownMinutes = 55;
    }

    // Ensure domainConfig has defaults
    const config = this.getConfig();
    if (!config.targetHost) {
      await this.updateConfig(this.getDefaultConfig());
    } else {
      const defaults = this.getDefaultConfig();

      // Adopt check types the stored config has never heard of. An agent configured before a
      // check existed keeps its old `checks` object forever — the default is only written when
      // there is no config at all — so shipping a new check would silently do nothing on every
      // existing agent. Additive only: a key that is already present is left exactly as it is,
      // because the operator may have tuned its thresholds.
      const storedChecks = config.checks || {};
      const missing = Object.keys(defaults.checks || {}).filter(k => !(k in storedChecks));
      if (missing.length) {
        logger.info(`ServerMaintenanceAgent: adopting new check(s) from defaults: ${missing.join(', ')}`);
        const merged = { ...storedChecks };
        for (const k of missing) merged[k] = defaults.checks[k];
        await this.updateConfig({ checks: merged });
      }

      // Always sync monitoredServices.apps from code defaults so new apps are picked up
      if (defaults.monitoredServices?.apps) {
        const currentApps = config.monitoredServices?.apps || [];
        const defaultApps = defaults.monitoredServices.apps;
        if (currentApps.length !== defaultApps.length) {
          logger.info(`ServerMaintenanceAgent: Syncing monitoredServices apps from ${currentApps.length} to ${defaultApps.length}`);
          await this.updateConfig({ monitoredServices: { ...config.monitoredServices, apps: defaultApps } });
        }
      }
    }

    // Ensure domainState has defaults
    const state = this.getState();
    if (!state.lastCheck && state.lastCheck !== null) {
      await this.updateState(this.getDefaultState());
    }

    // Find SSH connection for goliath
    const cfg = this.getConfig();
    try {
      const conn = await SSHConnection.findOne({ host: cfg.targetHost });
      if (conn) {
        this.sshConnectionId = conn.connectionId;
        logger.info(`ServerMaintenanceAgent: Found SSH connection ${this.sshConnectionId} for ${cfg.hostname}`);
      } else {
        logger.warn(`ServerMaintenanceAgent: No SSH connection found for ${cfg.targetHost}`);
      }
    } catch (error) {
      logger.error('ServerMaintenanceAgent: Failed to find SSH connection:', error.message);
    }

    logger.info(`ServerMaintenanceAgent initialized for: ${this.agentDoc.name}`);
  }

  async execute(options = {}) {
    const config = this.getConfig();
    const hostname = config.hostname || 'goliath';
    this.checkResults = {};

    logger.info(`ServerMaintenanceAgent: Starting maintenance check for ${hostname}`);

    try {
      // Connect to host via SSH
      const connected = await this.connectSSH();
      if (!connected) {
        await this.handleConnectionFailure();
        return { success: false, error: 'SSH connection failed' };
      }

      // Run all enabled checks in parallel
      const checks = this.buildCheckList(config);
      const results = await Promise.allSettled(checks.map(c => c.fn()));

      // Map results back to check names
      const checkReport = [];
      for (let i = 0; i < checks.length; i++) {
        const name = checks[i].name;
        const result = results[i];
        if (result.status === 'fulfilled') {
          this.checkResults[name] = result.value;
          checkReport.push(result.value);
        } else {
          this.checkResults[name] = { name, status: 'error', message: result.reason?.message || 'Unknown error' };
          checkReport.push(this.checkResults[name]);
        }
      }

      // Perform safe auto-cleanup
      let cleanupResult = null;
      if (config.autoCleanup) {
        cleanupResult = await this.performAutoCleanup(config);
      }

      // Analyze results and build alerts
      const alerts = this.analyzeResults(checkReport);

      // Queue dangerous actions for approval if needed
      await this.queueApprovals(config);

      // Unattended *arr updates (night window, one app per run)
      await this.autoUpdateArrApps(config, hostname).catch(err =>
        logger.error(`ServerMaintenanceAgent: arr auto-update failed: ${err.message}`));

      // Check for new alerts vs previously seen ones (suppress repeated warnings)
      const previousAlertKeys = new Set((this.getState().alertKeys || []));
      const currentAlertKeys = alerts.map(a => `${a.check}:${a.message}`);
      const newAlerts = currentAlertKeys.filter(k => !previousAlertKeys.has(k));
      const hasCritical = alerts.some(a => a.severity === 'critical');

      // Update state
      const stateUpdate = {
        lastCheck: new Date().toISOString(),
        lastSuccessfulCheck: new Date().toISOString(),
        consecutiveFailures: 0,
        diskUsage: this.checkResults.disk?.data || {},
        memoryUsage: this.checkResults.memory?.data || {},
        pendingUpdates: this.checkResults.updates?.data?.count || 0,
        services: this.checkResults.services?.data || {},
        dockerContainers: this.checkResults.docker?.data || [],
        alerts,
        alertKeys: currentAlertKeys,
        uptimeDays: this.checkResults.uptime?.data?.days || 0,
        ...(this._perfCounters?.at ? { perfCounters: this._perfCounters, performance: this.checkResults.performance?.data || {} } : {}),
        lastCleanup: cleanupResult ? new Date().toISOString() : this.getState().lastCleanup
      };
      if (this.checkResults.monitoredApps?.data) {
        const appKeys = Object.keys(this.checkResults.monitoredApps.data);
        logger.info(`ServerMaintenanceAgent: persisting monitoredApps: ${appKeys.length} apps [${appKeys.join(', ')}]`);
        stateUpdate.monitoredApps = this.checkResults.monitoredApps.data;
        stateUpdate.baselineRecorded = true;
      }
      await this.updateState(stateUpdate);

      // Send Telegram alert only for NEW or CRITICAL issues — suppress repeated warnings
      if (hasCritical || newAlerts.length > 0) {
        const message = this.buildAlertMessage(checkReport, alerts, cleanupResult);
        // A new alert that did not go out is still new: the next check reports it again.
        if (!await this.sendTelegramAlert(message)) {
          await this.updateState({ alertKeys: currentAlertKeys.filter(k => previousAlertKeys.has(k)) });
        }
      } else if (alerts.length > 0) {
        logger.info(`ServerMaintenanceAgent: ${alerts.length} repeated warning(s) suppressed — no new alerts`);
      }

      await this.log('maintenance_check', {
        hostname,
        checksRun: checks.length,
        alerts: alerts.length,
        cleanup: !!cleanupResult
      });

      // Disconnect SSH
      await this.disconnectSSH();

      const summary = `${hostname}: ${checks.length} checks, ${alerts.length} alert(s)`;
      logger.info(`ServerMaintenanceAgent: ${summary}`);

      return { success: true, summary, alerts: alerts.length, checksRun: checks.length };

    } catch (error) {
      logger.error(`ServerMaintenanceAgent: Maintenance check failed:`, error);
      await this.disconnectSSH();

      const state = this.getState();
      await this.updateState({
        lastCheck: new Date().toISOString(),
        consecutiveFailures: (state.consecutiveFailures || 0) + 1
      });

      // Alert on repeated failures
      if ((state.consecutiveFailures || 0) >= 2) {
        await this.sendTelegramAlert(
          `*${hostname} Maintenance Alert*\n\n` +
          `Failed ${(state.consecutiveFailures || 0) + 1} consecutive checks.\n` +
          `Error: ${error.message}`
        );
      }

      return { success: false, error: error.message };
    }
  }

  buildCheckList(config) {
    const checks = [];
    const c = config.checks || {};

    if (c.disk?.enabled) checks.push({ name: 'disk', fn: () => this.checkDisk(c.disk) });
    if (c.memory?.enabled) checks.push({ name: 'memory', fn: () => this.checkMemory(c.memory) });
    if (c.cpu?.enabled) checks.push({ name: 'cpu', fn: () => this.checkCPU(c.cpu) });
    if (c.performance?.enabled) checks.push({ name: 'performance', fn: () => this.checkPerformance(c.performance) });
    if (c.services?.enabled) checks.push({ name: 'services', fn: () => this.checkServices(c.services) });
    if (c.docker?.enabled) checks.push({ name: 'docker', fn: () => this.checkDocker() });
    if (c.updates?.enabled) checks.push({ name: 'updates', fn: () => this.checkUpdates() });
    if (c.ntp?.enabled) checks.push({ name: 'ntp', fn: () => this.checkNTP() });
    if (c.uptime?.enabled) checks.push({ name: 'uptime', fn: () => this.checkUptime() });
    if (c.temperature?.enabled) checks.push({ name: 'temperature', fn: () => this.checkTemperature(c.temperature) });
    if (c.vpn?.enabled) checks.push({ name: 'vpn', fn: () => this.checkVPN(c.vpn) });
    if (config.monitoredServices?.enabled) checks.push({ name: 'monitoredApps', fn: () => this.checkMonitoredServices(config.monitoredServices) });

    return checks;
  }

  // --- SSH Helpers ---

  async connectSSH() {
    if (!this.sshConnectionId) {
      logger.error('ServerMaintenanceAgent: No SSH connection ID configured');
      return false;
    }

    try {
      const result = await retryOperation(
        () => this.mainAgent.apiManager.executeAPI('ssh', 'execute', {
          action: 'connect',
          id: this.sshConnectionId
        }),
        { maxRetries: 2, baseDelay: 3000, operationName: 'SSH connect to goliath' }
      );
      return result?.success === true;
    } catch (error) {
      logger.error(`ServerMaintenanceAgent: SSH connect failed:`, error.message);
      return false;
    }
  }

  async disconnectSSH() {
    if (!this.sshConnectionId) return;
    try {
      await this.mainAgent.apiManager.executeAPI('ssh', 'execute', {
        action: 'disconnect',
        connectionId: this.sshConnectionId
      });
    } catch (error) {
      logger.debug(`ServerMaintenanceAgent: SSH disconnect error (non-fatal):`, error.message);
    }
  }

  /**
   * Run one command on the target host, bounded to a few concurrent SSH channels.
   *
   * execute() runs every check with Promise.allSettled over a SINGLE ssh2
   * connection, and checkMonitoredServices alone wants one exec channel per app.
   * sshd caps concurrent sessions per connection (`MaxSessions`, default 10 —
   * goliath runs the default), so the surplus channel opens were REFUSED. The
   * refusals were then swallowed by the check helpers and reported as "service
   * stopped": all ten monitored apps went false together on 2026-08-14 and the
   * manuallyStopped latch held them there, which silently disabled auto-restart
   * for every one of them.
   *
   * Limiting channels here fixes it for every caller, and keeps working if
   * someone adds a twelfth check or an eleventh app.
   */
  async runSSHCommand(command) {
    while (this._sshActiveChannels >= SSH_MAX_CONCURRENT_CHANNELS) {
      await new Promise(resolve => this._sshChannelWaiters.push(resolve));
    }
    this._sshActiveChannels++;
    try {
      const result = await this.mainAgent.apiManager.executeAPI('ssh', 'execute', {
        action: 'execute',
        connectionId: this.sshConnectionId,
        command
      });

      if (!result?.success) {
        throw new Error(`SSH command failed: ${result?.error || 'unknown error'}`);
      }

      return result.data?.stdout || '';
    } finally {
      this._sshActiveChannels--;
      const next = this._sshChannelWaiters.shift();
      if (next) next();
    }
  }

  // --- Check Methods ---

  async checkDisk(config) {
    const output = await this.runSSHCommand('df -h --output=target,pcent,avail | grep -v Mounted');
    const mounts = {};
    let status = 'ok';
    const issues = [];
    const mediaPatterns = config.mediaDrivePatterns || ['/media/HDD', '/media/ML'];
    const mediaMinFreeGB = config.mediaMinFreeGB || 20;
    const secCfg = config.securityDrive || {};

    for (const line of output.trim().split('\n')) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 3) continue;

      const mount = parts[0];
      const usedPct = parseInt(parts[1], 10);
      const avail = parts[2];

      if (isNaN(usedPct)) continue;

      mounts[mount] = { usedPct, avail };

      // Parse available space to GB for comparison
      const availGB = this.parseSpaceToGB(avail);

      // Media drives (HDD1-6, MediaLibrary*): these are expected near-full.
      // Only alert if free space drops below mediaMinFreeGB, not on percentage.
      const isMediaDrive = mediaPatterns.some(p => mount.startsWith(p));
      if (isMediaDrive) {
        if (availGB !== null && availGB < mediaMinFreeGB) {
          status = 'critical';
          issues.push(`${mount} at ${usedPct}% — only ${avail} free (media drive critical)`);
        }
        // Otherwise, media drives at 99% with 40-50G free is normal — no alert
        continue;
      }

      // Security drive: auto-cleanup when above threshold
      if (secCfg.mount && mount === secCfg.mount) {
        if (usedPct >= (secCfg.cleanupThresholdPct || 85)) {
          logger.info(`ServerMaintenanceAgent: Security drive at ${usedPct}%, running cleanup`);
          await this.runSecurityCleanup(secCfg);
          issues.push(`${mount} at ${usedPct}% — auto-cleanup triggered`);
          if (status !== 'critical') status = 'warning';
        }
        continue;
      }

      // High-threshold drives: use per-drive override thresholds
      const highThreshold = config.highThresholdDrives?.[mount];
      if (highThreshold) {
        const warnAt = highThreshold.warningThresholdPct || 95;
        if (usedPct >= warnAt) {
          if (status !== 'critical') status = 'warning';
          issues.push(`${mount} at ${usedPct}% (warning)`);
        }
        continue;
      }

      // All other drives: standard thresholds
      if (usedPct >= (config.criticalThresholdPct || 95)) {
        status = 'critical';
        issues.push(`${mount} at ${usedPct}% (critical)`);
      } else if (usedPct >= (config.warningThresholdPct || 80)) {
        if (status !== 'critical') status = 'warning';
        issues.push(`${mount} at ${usedPct}% (warning)`);
      }
    }

    // Usage alone missed a drive that had dropped off the bus: Goliath's USB disk came back as sdj
    // while /media/Torrents stayed mounted on the dead sdc1, and every read failed with an
    // input/output error until it was remounted by hand (2026-10-10).
    try {
      for (const issue of await this.checkMountHealth()) {
        status = 'critical';
        issues.push(issue);
      }
    } catch (err) {
      logger.warn(`ServerMaintenanceAgent: mount health check failed: ${err.message}`);
    }

    return { name: 'disk', status, data: mounts, issues };
  }

  /**
   * Mounts whose block device no longer exists, and existing disks logging I/O errors in the last
   * 15 minutes (a vanished device's errors are already covered by its mount, and stop mattering once
   * it is remounted).
   * A gone device whose fstab UUID is present again is named, with the remount that fixes it.
   */
  async checkMountHealth() {
    const output = await this.runSSHCommand(
      'awk \'$1 ~ "^/dev/" {print $1, $2}\' /proc/mounts | while read dev mp; do ' +
      '[ -b "$dev" ] && continue; ' +
      'u=$(awk -v m="$mp" \'$1 !~ /^#/ && $2 == m {print $1}\' /etc/fstab | head -1); ' +
      'new=""; [ -n "$u" ] && new=$(findfs "$u" 2>/dev/null); echo "GONE $dev $mp ${new:--}"; done; ' +
      'journalctl -k --since "-15 min" --no-pager 2>/dev/null | grep -oE "I/O error,? (on )?dev [a-z0-9]+" | awk \'{print $NF}\' | sort | uniq -c | while read n d; do [ -b "/dev/$d" ] && echo "IOERR $d $n"; done; true'
    );
    const issues = [];
    const gone = new Set();
    for (const line of output.trim().split('\n')) {
      const parts = line.trim().split(/\s+/);
      if (parts[0] === 'GONE' && parts.length >= 4) {
        const [, dev, mp, now] = parts;
        gone.add(dev.replace('/dev/', ''));
        issues.push(now !== '-'
          ? `${mp} is mounted on ${dev}, which no longer exists — the disk came back as ${now}. Remount: stop what uses it, then umount -l ${mp} && mount ${mp}`
          : `${mp} is mounted on ${dev}, which no longer exists — the disk dropped off and has not come back`);
      } else if (parts[0] === 'IOERR' && parts.length >= 3) {
        const [, dev, count] = parts;
        if (gone.has(dev)) continue;
        issues.push(`/dev/${dev}: ${count} kernel I/O error(s) in the last 15 minutes`);
      }
    }
    return issues;
  }

  parseSpaceToGB(str) {
    if (!str) return null;
    const match = str.match(/^([\d.]+)([TGMK])?$/i);
    if (!match) return null;
    const val = parseFloat(match[1]);
    const unit = (match[2] || '').toUpperCase();
    if (unit === 'T') return val * 1024;
    if (unit === 'G') return val;
    if (unit === 'M') return val / 1024;
    if (unit === 'K') return val / (1024 * 1024);
    return val;
  }

  async runSecurityCleanup(secCfg) {
    const script = secCfg.cleanupScript || '/media/Security/clear.sh';
    try {
      const output = await this.runSSHCommand(`bash ${script} 2>&1`);
      logger.info(`ServerMaintenanceAgent: Security cleanup output: ${output.trim()}`);

      // Check usage after cleanup
      const postOutput = await this.runSSHCommand(`df -h --output=pcent,avail ${secCfg.mount} | tail -1`);
      const postParts = postOutput.trim().split(/\s+/);
      logger.info(`ServerMaintenanceAgent: Security drive after cleanup: ${postParts[0]} used, ${postParts[1]} free`);

      await this.log('security_cleanup', {
        script,
        output: output.trim(),
        postCleanup: postOutput.trim()
      });
    } catch (error) {
      logger.error(`ServerMaintenanceAgent: Security cleanup failed:`, error.message);
    }
  }

  async checkMemory(config) {
    const output = await this.runSSHCommand('free -m');
    const lines = output.trim().split('\n');
    let status = 'ok';
    const issues = [];
    const data = {};

    for (const line of lines) {
      if (line.startsWith('Mem:')) {
        const parts = line.split(/\s+/);
        const total = parseInt(parts[1], 10);
        const used = parseInt(parts[2], 10);
        const usedPct = Math.round((used / total) * 100);
        data.totalMB = total;
        data.usedMB = used;
        data.usedPct = usedPct;

        if (usedPct >= (config.warningThresholdPct || 85)) {
          status = 'warning';
          issues.push(`Memory at ${usedPct}%`);
        }
      } else if (line.startsWith('Swap:')) {
        const parts = line.split(/\s+/);
        data.swapTotalMB = parseInt(parts[1], 10);
        data.swapUsedMB = parseInt(parts[2], 10);
      }
    }

    return { name: 'memory', status, data, issues };
  }

  async checkCPU(config) {
    const output = await this.runSSHCommand('cat /proc/loadavg');
    const parts = output.trim().split(/\s+/);
    const load1 = parseFloat(parts[0]);
    const load5 = parseFloat(parts[1]);
    const load15 = parseFloat(parts[2]);

    let status = 'ok';
    const issues = [];

    if (load1 >= (config.warningLoadAvg || 4.0)) {
      status = 'warning';
      issues.push(`Load avg: ${load1}/${load5}/${load15}`);
    }

    return { name: 'cpu', status, data: { load1, load5, load15 }, issues };
  }

  /**
   * How slow the host has been since the last check: share of time every task stalled on disk or memory (PSI "full"
   * totals, µs), swap use, Jellyfin's reply time, and, from Jellyfin's log in the last hour, database timeouts,
   * playback starts and library scans. A scan that overlaps playback is named: it locks Jellyfin's database for minutes.
   */
  async checkPerformance(config = {}) {
    const log = config.jellyfinLog || '/var/log/jellyfin';
    const url = config.jellyfinUrl || 'http://127.0.0.1:8096';
    const cmd = [
      'echo T $(date +%s)',
      'for r in io memory; do echo P $r $(grep full /proc/pressure/$r 2>/dev/null | sed -E "s/.*total=//"); done',
      "free -m | awk '/^Swap:/{print \"S\", $2, $3}'",
      `echo J $(curl -s -o /dev/null -m 15 -w '%{http_code} %{time_total}' ${url}/System/Info/Public 2>/dev/null || echo 000 15)`,
      `f=${log}/jellyfin$(date +%Y%m%d).log; c="[$(date -d '-60 min' '+%Y-%m-%d %H:%M')"; [ -f "$f" ] && awk -v c="$c" 'substr($0,1,17)>=c' "$f" | awk '/Failed executing DbCommand/{d++} /Adding playback tracker/{p++} /Validating media library/{v++} END{print "L", d+0, p+0, v+0}'`
    ].join('; ');
    const out = await this.runSSHCommand(cmd);
    const data = { ioStallPct: null, memStallPct: null };
    const prev = this.getState().perfCounters || {};
    const now = {};
    for (const line of String(out).split('\n')) {
      const f = line.trim().split(/\s+/);
      if (f[0] === 'T') now.at = Number(f[1]);
      else if (f[0] === 'P' && f[2]) now[f[1]] = Number(f[2]);
      else if (f[0] === 'S') { const [tot, used] = [Number(f[1]), Number(f[2])]; data.swapPct = tot > 0 ? Math.round(used / tot * 100) : 0; }
      else if (f[0] === 'J') { data.jellyfinStatus = Number(f[1]); data.jellyfinMs = Math.round(Number(f[2]) * 1000); }
      else if (f[0] === 'L') { data.dbTimeouts = Number(f[1]); data.playbacks = Number(f[2]); data.libraryScans = Number(f[3]); }
    }
    const secs = now.at && prev.at ? now.at - prev.at : 0;
    if (secs > 60) {
      for (const [k, key] of [['io', 'ioStallPct'], ['memory', 'memStallPct']]) {
        if (Number.isFinite(now[k]) && Number.isFinite(prev[k]) && now[k] >= prev[k]) data[key] = +((now[k] - prev[k]) / 1e6 / secs * 100).toFixed(1);
      }
      data.overSec = secs;
    }
    this._perfCounters = now;
    const issues = [];
    const over = data.overSec ? ` over the last ${Math.round(data.overSec / 60)} min` : '';
    if (data.ioStallPct >= (config.ioStallWarnPct ?? 5)) issues.push(`Disk stalls: everything waited on disk ${data.ioStallPct}% of the time${over}`);
    if (data.memStallPct >= (config.memStallWarnPct ?? 5)) issues.push(`Memory stalls: everything waited on memory ${data.memStallPct}% of the time${over}`);
    if (data.swapPct >= (config.swapWarnPct ?? 90) && data.memStallPct >= 1) issues.push(`Swap ${data.swapPct}% full and paging`);
    if (Number.isFinite(data.jellyfinStatus) && (data.jellyfinStatus !== 200 || data.jellyfinMs >= (config.jellyfinSlowMs ?? 2000))) issues.push(`Jellyfin answered ${data.jellyfinStatus === 200 ? `slowly (${data.jellyfinMs} ms)` : `with HTTP ${data.jellyfinStatus || 'nothing'}`}`);
    if (data.dbTimeouts > 0) issues.push(`Jellyfin database timed out ${data.dbTimeouts}× in the last hour${data.libraryScans ? ' during a library scan' : ''}`);
    if (data.libraryScans > 0 && data.playbacks > 0) issues.push(`A Jellyfin library scan ran while someone was watching (it locks the database for minutes; schedule it at night: "move the jellyfin library scan to 4am")`);
    return { name: 'performance', status: issues.length ? 'warning' : 'ok', data, issues };
  }

  async checkServices(config) {
    const watchList = config.watch || ['sshd', 'smbd', 'docker'];
    const data = {};
    let status = 'ok';
    const issues = [];

    for (const svc of watchList) {
      try {
        const output = await this.runSSHCommand(`systemctl is-active ${svc} 2>/dev/null || echo inactive`);
        const svcStatus = output.trim();
        data[svc] = svcStatus;

        if (svcStatus !== 'active') {
          status = 'critical';
          issues.push(`${svc} is ${svcStatus}`);
        }
      } catch {
        data[svc] = 'unknown';
        status = 'warning';
        issues.push(`${svc} check failed`);
      }
    }

    return { name: 'services', status, data, issues };
  }

  async checkDocker() {
    let status = 'ok';
    const issues = [];
    const data = [];

    try {
      const output = await this.runSSHCommand("docker ps --format '{{.Names}}\t{{.Status}}' 2>/dev/null");
      for (const line of output.trim().split('\n')) {
        if (!line.trim()) continue;
        const [name, ...statusParts] = line.split('\t');
        const containerStatus = statusParts.join('\t');
        data.push({ name, status: containerStatus });

        if (containerStatus && containerStatus.toLowerCase().includes('unhealthy')) {
          status = 'warning';
          issues.push(`Container ${name} is unhealthy`);
        }
      }
    } catch {
      // Docker might not be installed
      return { name: 'docker', status: 'ok', data: [], issues: [], message: 'Docker not available' };
    }

    return { name: 'docker', status, data, issues };
  }

  async checkUpdates() {
    let count = 0;
    try {
      const output = await this.runSSHCommand('apt list --upgradable 2>/dev/null | grep -c upgradable || echo 0');
      count = parseInt(output.trim(), 10) || 0;
    } catch {
      count = 0;
    }

    // Informational only — apt updates are routine and should not generate alerts
    return {
      name: 'updates',
      status: 'ok',
      data: { count },
      issues: []
    };
  }

  async checkNTP() {
    let status = 'ok';
    const issues = [];

    try {
      const output = await this.runSSHCommand('timedatectl show --property=NTPSynchronized --value 2>/dev/null || echo unknown');
      const synced = output.trim();

      if (synced === 'no') {
        status = 'warning';
        issues.push('NTP not synchronized');
      }

      return { name: 'ntp', status, data: { synchronized: synced === 'yes' }, issues };
    } catch {
      return { name: 'ntp', status: 'ok', data: { synchronized: null }, issues: [] };
    }
  }

  async checkUptime() {
    try {
      const output = await this.runSSHCommand('uptime -s');
      const bootTime = new Date(output.trim());
      const days = Math.floor((Date.now() - bootTime.getTime()) / (1000 * 60 * 60 * 24));

      return {
        name: 'uptime',
        status: 'ok',
        data: { bootTime: bootTime.toISOString(), days },
        issues: []
      };
    } catch {
      return { name: 'uptime', status: 'ok', data: { days: 0 }, issues: [] };
    }
  }

  /**
   * VPN / egress health.
   *
   * Asserts three things, because any one of them alone lies:
   *   1. the tunnel interface exists — but a zombie daemon reports "Connected" over a dead
   *      tunnel, so the vendor CLI's own status is not evidence;
   *   2. egress actually works — a killswitch blackhole answers HTTP 000 while every local
   *      check still passes;
   *   3. the exit is still in the expected country — a tunnel that silently moved region is
   *      up, reachable, and wrong.
   *
   * Reported as `critical` when there is no egress at all (that is a total WAN outage on a
   * VPN-only host) and `warning` for a wrong exit or a missing interface with egress intact.
   */
  async checkVPN(config = {}) {
    const iface = config.interface || 'tun0';
    const expectedCountry = config.expectedCountry || null;
    const watchdog = config.watchdogProcess || null;
    const expectedWatchdogCount = config.expectedWatchdogCount ?? 1;

    let status = 'ok';
    const issues = [];
    const data = { interface: iface, tunnelUp: null, egressIp: null, country: null, watchdogCount: null };

    try {
      const link = await this.runSSHCommand(`ip link show ${iface} 2>/dev/null | head -1 || true`);
      data.tunnelUp = /state (UP|UNKNOWN)/.test(link) || link.includes(`${iface}:`);

      // A real request out. `-s -m 10 -o /dev/null -w %{http_code}` gives 000 on a blackhole
      // rather than hanging, which is exactly the killswitch signature.
      const egress = await this.runSSHCommand(
        'curl -s -m 10 https://ifconfig.me/ip 2>/dev/null || true'
      );
      data.egressIp = (egress || '').trim() || null;

      if (!data.egressIp) {
        status = 'critical';
        issues.push(`No egress: nothing reached the internet through ${iface}. Every local check still passes, so this is invisible without this probe.`);
      } else if (expectedCountry) {
        const geo = await this.runSSHCommand(
          'curl -s -m 10 http://ip-api.com/json 2>/dev/null || true'
        );
        try {
          const parsed = JSON.parse(geo);
          data.country = parsed.countryCode || null;
        } catch {
          data.country = null;
        }
        if (data.country && data.country !== expectedCountry) {
          status = 'warning';
          issues.push(`VPN exit is in ${data.country}, expected ${expectedCountry}.`);
        } else if (!data.country) {
          issues.push('Egress works but the exit country could not be read (geo lookup failed) — not treated as a fault.');
        }
      }

      if (!data.tunnelUp && data.egressIp) {
        if (status === 'ok') status = 'warning';
        issues.push(`Egress works but ${iface} is absent — traffic is leaving outside the tunnel.`);
      }

      if (watchdog) {
        // `pgrep -f` matches FULL command lines, and the shell that runs this probe has the
        // pattern sitting in its own command line — so a plain `pgrep -fc netcheck.sh`
        // counts itself and reports 2 when exactly one watchdog is running. That false
        // positive is worse than a missing check: the alert it raises ("racing watchdogs")
        // is the signature of a real past outage (goliath, 2026-08-06), so a permanent
        // false alarm trains the operator to ignore the genuine one.
        //
        // Wrapping the first character and any dots in character classes means the literal
        // pattern no longer appears in our own command line, while the regex still matches
        // the real process: `netcheck.sh` -> `[n]etcheck[.]sh`. Verified live on goliath —
        // the old form returned 2, this returns 1, against a single running watchdog.
        const selfSafe = String(watchdog)
          .replace(/'/g, '')
          .replace(/\./g, '[.]')
          .replace(/^(.)/, '[$1]');
        const count = await this.runSSHCommand(`pgrep -fc '${selfSafe}' 2>/dev/null || echo 0`);
        data.watchdogCount = parseInt((count || '0').trim(), 10) || 0;
        if (data.watchdogCount > expectedWatchdogCount) {
          if (status === 'ok') status = 'warning';
          issues.push(`${data.watchdogCount} copies of ${watchdog} are running, expected ${expectedWatchdogCount} — racing watchdogs caused a past outage.`);
        }
      }

      return { name: 'vpn', status, data, issues };
    } catch (error) {
      // A failure to run the probe is not a failure of the tunnel. Say so rather than
      // reporting a green check or inventing an outage.
      return {
        name: 'vpn',
        status: 'warning',
        data,
        issues: [`VPN check could not run: ${error.message}`]
      };
    }
  }

  async checkTemperature(config) {
    let status = 'ok';
    const issues = [];
    const data = { temps: [] };

    try {
      // Try sensors first, then thermal zones
      let output;
      try {
        output = await this.runSSHCommand('sensors 2>/dev/null | grep -oP "[+-]\\d+\\.\\d+°C" | head -5');
      } catch {
        output = '';
      }

      if (!output.trim()) {
        output = await this.runSSHCommand('cat /sys/class/thermal/thermal_zone*/temp 2>/dev/null || echo ""');
        // thermal_zone temps are in millidegrees
        for (const line of output.trim().split('\n')) {
          const raw = parseInt(line.trim(), 10);
          if (!isNaN(raw) && raw > 0) {
            const tempC = raw / 1000;
            data.temps.push(tempC);
            if (tempC >= (config.warningTempC || 75)) {
              status = 'warning';
              issues.push(`Temperature: ${tempC}°C`);
            }
          }
        }
      } else {
        for (const match of output.matchAll(/[+-](\d+\.?\d*)/g)) {
          const tempC = parseFloat(match[1]);
          data.temps.push(tempC);
          if (tempC >= (config.warningTempC || 75)) {
            status = 'warning';
            issues.push(`Temperature: ${tempC}°C`);
          }
        }
      }
    } catch {
      // No temperature data available
    }

    return { name: 'temperature', status, data, issues };
  }

  // --- Monitored Application Services ---

  async checkMonitoredServices(config) {
    const apps = config.apps || [];
    const state = this.getState();
    const prevApps = state.monitoredApps || {};
    const isBaseline = !state.baselineRecorded;
    const data = {};
    let status = 'ok';
    const issues = [];
    const restartedApps = [];

    for (const app of apps) {
      const prev = prevApps[app.name] || {};
      const appState = {
        running: false,
        manuallyStopped: prev.manuallyStopped || false,
        version: prev.version || null,
        versionCheckedAt: prev.versionCheckedAt || null,
        lastSeen: prev.lastSeen || null,
        error: null,
        checkFailed: false,
        extra: null
      };

      try {
        // Determine if service is running
        if (app.checkMethod === 'process') {
          appState.running = await this.isProcessRunning(app.processPattern);
        } else {
          // systemd check — try primary unit, then alternate units if defined
          let activeState = await this.getSystemdState(app.unit);
          if (activeState !== 'active' && app.altUnits) {
            for (const alt of app.altUnits) {
              activeState = await this.getSystemdState(alt);
              if (activeState === 'active') break;
            }
          }
          appState.running = activeState === 'active';
        }

        // ExpressVPN: also check connection status
        if (app.statusCmd) {
          try {
            const statusOutput = await this.runSSHCommand(`${app.statusCmd} 2>/dev/null || echo "unknown"`);
            const cleaned = statusOutput.replace(/\x1b\[[0-9;]*m/g, '').trim();
            appState.extra = cleaned;
            // If expressvpn daemon is active but not connected, flag it
            if (app.name === 'expressvpn' && appState.running && !cleaned.toLowerCase().includes('connected to') && !cleaned.toLowerCase().includes('not logged in')) {
              issues.push(`expressvpn: daemon running but not connected (${cleaned})`);
              if (status !== 'critical') status = 'warning';
            }
          } catch {
            // Non-fatal
          }
        }

        // Fetch version (throttled — once a day). It used to be read only when none was
        // stored, so the first reading stuck forever: goliath's state still said radarr
        // 5.28 / sonarr 3.0.10 / prowlarr 1.37 (old dpkg records) on 2026-11-03 while 7.0.1 /
        // 5.0.0 / 3.0.0 ran. Apps that update themselves need a fresh reading.
        const checkedAt = appState.versionCheckedAt ? new Date(appState.versionCheckedAt).getTime() : 0;
        if (!appState.version || Date.now() - checkedAt > 24 * 3600 * 1000) {
          appState.version = (await this.getAppVersion(app)) || appState.version;
          appState.versionCheckedAt = new Date().toISOString();
        }

        if (appState.running) {
          appState.lastSeen = new Date().toISOString();
          // If it was marked manually stopped but is now running, clear the flag
          if (appState.manuallyStopped) {
            appState.manuallyStopped = false;
            logger.info(`ServerMaintenanceAgent: ${app.name} was manually stopped but is now running again`);
          }
        } else if (!appState.running) {
          // Service is not running
          if (isBaseline) {
            // First check — just record the state, don't act
            logger.info(`ServerMaintenanceAgent: Baseline - ${app.name} is not running (recording as-is)`);
            appState.manuallyStopped = true;
          } else if (appState.manuallyStopped) {
            // Already known to be manually stopped — just note it
            logger.debug(`ServerMaintenanceAgent: ${app.name} still manually stopped, skipping`);
          } else if (prev.running) {
            // Was running last time, now it's not — determine cause
            const wasCleanStop = await this.wasCleanStop(app);
            if (wasCleanStop) {
              // Manual/clean stop — mark it, don't restart
              appState.manuallyStopped = true;
              issues.push(`${app.name}: manually stopped since last check`);
              if (status !== 'critical') status = 'warning';
              logger.info(`ServerMaintenanceAgent: ${app.name} was cleanly stopped — marking as manual`);
            } else {
              // Crash — auto-restart
              logger.warn(`ServerMaintenanceAgent: ${app.name} appears crashed — attempting restart`);
              const restarted = await this.restartApp(app);
              if (restarted) {
                appState.running = true;
                appState.lastSeen = new Date().toISOString();
                appState.error = null;
                restartedApps.push(app.name);
                issues.push(`${app.name}: crashed and auto-restarted`);
              } else {
                appState.error = 'Restart failed';
                status = 'critical';
                issues.push(`${app.name}: crashed, restart FAILED`);
              }
            }
          } else {
            // Was not running before either and not manually stopped — might have been missed
            // Treat as manually stopped to avoid unexpected starts
            appState.manuallyStopped = true;
          }
        }
      } catch (error) {
        // A check that could not run is NOT an outage. Reporting it as one is how
        // ten healthy services came to read "stopped" for over a week, and how the
        // manuallyStopped latch silently disabled their auto-restart. Carry the
        // last known state forward and say plainly that the check failed.
        const errMsg = error?.message || String(error);
        appState.error = errMsg;
        appState.checkFailed = true;
        appState.running = prev.running ?? false;
        appState.manuallyStopped = prev.manuallyStopped || false;
        issues.push(`${app.name}: check could not run — ${errMsg}`);
        if (status !== 'critical') status = 'warning';
        logger.warn(`ServerMaintenanceAgent: ${app.name} check could not run: ${errMsg}`);
      }

      data[app.name] = appState;
    }

    // Debug: log which apps made it into data vs configured
    const configuredNames = apps.map(a => a.name);
    const dataNames = Object.keys(data);
    if (dataNames.length !== configuredNames.length) {
      const missing = configuredNames.filter(n => !dataNames.includes(n));
      logger.warn(`ServerMaintenanceAgent: monitoredApps mismatch — configured ${configuredNames.length} but data has ${dataNames.length}. Missing: ${missing.join(', ')}`);
    }

    // Log restarts
    if (restartedApps.length > 0) {
      await this.log('service_auto_restart', { restarted: restartedApps });
    }

    return { name: 'monitoredApps', status, data, issues };
  }

  /**
   * Both of these used to swallow the error and answer "not running". That made a
   * failed SSH channel indistinguishable from a stopped service — the exact
   * confusion that reported ten healthy services as down for over a week. They
   * now throw, and the caller records a check failure instead of inventing an
   * outage.
   */
  async isProcessRunning(pattern) {
    const output = await this.runSSHCommand(`pgrep -f "${pattern}" >/dev/null 2>&1 && echo running || echo stopped`);
    const trimmed = output.trim();
    if (trimmed !== 'running' && trimmed !== 'stopped') {
      throw new Error(`unusable pgrep output for "${pattern}": ${JSON.stringify(trimmed.slice(0, 80))}`);
    }
    return trimmed === 'running';
  }

  async getSystemdState(unit) {
    const output = await this.runSSHCommand(`systemctl is-active ${unit} 2>/dev/null || echo inactive`);
    const trimmed = output.trim();
    if (!trimmed) {
      throw new Error(`empty systemctl is-active response for ${unit}`);
    }
    return trimmed;
  }

  async wasCleanStop(app) {
    // For process-based checks, we can't easily tell — assume crash
    if (app.checkMethod === 'process') return false;

    try {
      // Check systemd Result field: "success" = clean stop, anything else = crash/failure
      const output = await this.runSSHCommand(
        `systemctl show -p Result ${app.unit} --value 2>/dev/null || echo unknown`
      );
      const result = output.trim();
      return result === 'success';
    } catch {
      return false;
    }
  }

  async restartApp(app) {
    // VPN pre-check: refuse to restart VPN-dependent services if VPN is not connected
    if (app.requiresVpn) {
      try {
        const vpnState = await this.runSSHCommand(`systemctl is-active expressvpn-service 2>/dev/null || systemctl is-active expressvpn 2>/dev/null || echo inactive`);
        if (vpnState.trim() !== 'active') {
          logger.warn(`ServerMaintenanceAgent: Refusing to restart ${app.name} — expressvpn service is not active`);
          return false;
        }
        const vpnStatus = await this.runSSHCommand(`expressvpnctl status 2>/dev/null || expressvpn status 2>/dev/null || echo "unknown"`);
        const cleaned = vpnStatus.replace(/\x1b\[[0-9;]*m/g, '').trim();
        if (!cleaned.toLowerCase().includes('connected to')) {
          logger.warn(`ServerMaintenanceAgent: Refusing to restart ${app.name} — VPN not connected (${cleaned})`);
          return false;
        }
        logger.info(`ServerMaintenanceAgent: VPN connected, proceeding with ${app.name} restart`);
      } catch (error) {
        logger.warn(`ServerMaintenanceAgent: Refusing to restart ${app.name} — VPN check failed: ${error.message}`);
        return false;
      }
    }

    const cmd = app.restartCmd || `systemctl restart ${app.unit}`;
    try {
      await this.runSSHCommand(`${cmd} 2>&1`);
      // Verify it came back
      await new Promise(resolve => setTimeout(resolve, 3000));

      if (app.checkMethod === 'process') {
        return await this.isProcessRunning(app.processPattern);
      } else {
        const state = await this.getSystemdState(app.unit);
        return state === 'active';
      }
    } catch (error) {
      logger.error(`ServerMaintenanceAgent: Failed to restart ${app.name}:`, error.message);
      return false;
    }
  }

  async getAppVersion(app) {
    try {
      // For expressvpn: try expressvpnctl first (newer CLI), fall back to legacy
      if (app.name === 'expressvpn') {
        const ctlVer = await this.runSSHCommand('expressvpnctl --version 2>/dev/null || echo ""');
        if (ctlVer.trim()) return ctlVer.trim();
      }

      // *arr apps: the API first — a leftover dpkg record can name a long-gone version
      if (ARR_API_VERSION[app.name] && app.port) {
        const status = await this.arrApi(app, 'GET', 'system/status').catch(() => null);
        if (status?.version) return status.version;
      }

      // dpkg (jellyfin, calibre, …)
      const output = await this.runSSHCommand(
        `dpkg -l ${app.name} 2>/dev/null | awk '/^ii/{print $3}' || echo ""`
      );
      const ver = output.trim();
      if (ver) return ver;

      return null;
    } catch {
      return null;
    }
  }

  /**
   * Call an *arr app's local API on the host. The API key is read from
   * config.xml inside the remote shell so it never crosses into our logs.
   * Returns parsed JSON, or null when the app answers nothing parseable.
   */
  async arrApi(app, method, path, body) {
    const apiVer = ARR_API_VERSION[app.name];
    if (!apiVer || !app.port) return null;
    const keyCmd = `K=$(sed -n 's/.*<ApiKey>\\(.*\\)<\\/ApiKey>.*/\\1/p' /var/lib/${app.name}/config.xml 2>/dev/null)`;
    const data = body ? ` -H 'Content-Type: application/json' -d '${JSON.stringify(body).replace(/'/g, "'\\''")}'` : '';
    const out = await this.runSSHCommand(
      `${keyCmd}; [ -n "$K" ] && curl -sf -m 30 -X ${method} -H "X-Api-Key: $K"${data} http://localhost:${app.port}/api/${apiVer}/${path} 2>/dev/null || echo ""`
    );
    try { return JSON.parse(out.trim()); } catch { return null; }
  }

  /**
   * Update an *arr app through its own updater: take the app's built-in backup
   * (config + database) first, then run ApplicationUpdate. installMajorUpdate is
   * set because the auto-updater skips major versions, which is what left
   * sonarr parked on 4.0.20 with 5.0.0 installable (2026-10-14).
   * Returns a handleCommand-shaped result, or null if the API is unreachable.
   */
  async updateArrApp(app, hostname) {
    const status = await this.arrApi(app, 'GET', 'system/status');
    if (!status?.version) return null;
    const preVersion = status.version;

    const updates = await this.arrApi(app, 'GET', 'update');
    const target = Array.isArray(updates) ? updates.find(u => u.installable && !u.installed) : null;
    if (!target) {
      return { success: true, upToDate: true, message: `**${hostname}**: ${app.name} is already up to date (${preVersion}, ${status.branch || 'unknown'} branch)` };
    }

    // 1. Backup — refuse to update without a completed one. A Backups/ subfolder left
    // owned by root (a manual root backup on goliath, 2026-04-03) makes the app's own
    // backup fail "not writable", which blocked radarr/lidarr/prowlarr updates
    // (2026-11-03). Give the folder back to the app's user first.
    await this.runSSHCommand(
      `D=/var/lib/${app.name}; [ -d "$D/Backups" ] && O=$(stat -c %U:%G "$D") && ` +
      `[ -n "$(find "$D/Backups" ! -user "\${O%%:*}" -print -quit 2>/dev/null)" ] && ` +
      `chown -R "$O" "$D/Backups" && echo fixed || true`
    ).then(out => {
      if (/fixed/.test(out)) logger.info(`ServerMaintenanceAgent: ${app.name} Backups folder was not owned by its user; fixed`);
    }).catch(() => {});
    const backupCmd = await this.arrApi(app, 'POST', 'command', { name: 'Backup' });
    if (!backupCmd?.id) {
      return { success: false, message: `**${hostname}**: ${app.name} backup could not be started — update NOT attempted (${preVersion} → ${target.version} pending)` };
    }
    let backupState = backupCmd.status;
    let backupInfo = null;
    for (let waited = 0; !['completed', 'failed', 'aborted', 'cancelled'].includes(backupState) && waited < ARR_BACKUP_TIMEOUT_MS; waited += ARR_POLL_MS) {
      await new Promise(r => setTimeout(r, ARR_POLL_MS));
      backupInfo = await this.arrApi(app, 'GET', `command/${backupCmd.id}`);
      backupState = backupInfo?.status;
    }
    if (backupState !== 'completed') {
      const why = String(backupInfo?.exception || backupInfo?.message || '').split('\n')[0].slice(0, 200);
      return { success: false, message: `**${hostname}**: ${app.name} backup ended "${backupState || 'unknown'}" — update NOT attempted (${preVersion} → ${target.version} pending)${why ? `\nReason: ${why}` : ''}` };
    }
    const backups = await this.arrApi(app, 'GET', 'system/backup');
    const backupName = Array.isArray(backups) && backups.length
      ? backups.sort((a, b) => new Date(b.time) - new Date(a.time))[0].name
      : 'built-in backup';

    // 2. Update — the app restarts itself; poll until it answers with a new version
    logger.info(`ServerMaintenanceAgent: updating ${app.name} on ${hostname} ${preVersion} → ${target.version} (backup ${backupName})`);
    await this.arrApi(app, 'POST', 'command', { name: 'ApplicationUpdate', installMajorUpdate: true });
    let postVersion = preVersion;
    for (let waited = 0; postVersion === preVersion && waited < ARR_UPDATE_TIMEOUT_MS; waited += ARR_POLL_MS) {
      await new Promise(r => setTimeout(r, ARR_POLL_MS));
      postVersion = (await this.arrApi(app, 'GET', 'system/status').catch(() => null))?.version || postVersion;
    }
    const unitState = (await this.runSSHCommand(`systemctl is-active ${app.unit} 2>/dev/null || echo inactive`).catch(() => 'unknown')).trim();

    if (postVersion === preVersion) {
      return { success: false, message: `**${hostname}**: ${app.name} update to ${target.version} did not take effect (still ${preVersion}, unit ${unitState}). Backup: ${backupName}. See /var/lib/${app.name}/UpdateLogs/` };
    }
    if (unitState !== 'active') {
      return { success: false, message: `**${hostname}**: ${app.name} updated ${preVersion} → ${postVersion} but the unit is ${unitState}. Backup: ${backupName}` };
    }
    return { success: true, updated: true, message: `**${hostname}**: Updated ${app.name} (${preVersion} → ${postVersion})\nBackup: ${backupName}\nStatus: ${unitState}` };
  }

  /**
   * Unattended *arr updates, run from the hourly check. Inside the configured
   * local-time window it walks the *arr apps not yet handled today; up-to-date
   * apps cost one API call, and the run stops after the first app that needed an
   * update (bounded by the 20-min session). Apps the owner stopped are skipped.
   */
  async autoUpdateArrApps(config, hostname) {
    const cfg = { enabled: true, windowStartHour: 3, windowEndHour: 7, ...(config.arrAutoUpdate || {}) };
    if (!cfg.enabled) return null;
    const now = new Date();
    const hour = now.getHours();
    if (hour < cfg.windowStartHour || hour >= cfg.windowEndHour) return null;

    const state = this.getState();
    const today = now.toLocaleDateString('en-CA');
    const prev = state.arrAutoUpdate || {};
    const handled = prev.date === today ? [...(prev.handled || [])] : [];
    const history = Array.isArray(prev.history) ? prev.history : [];
    const apps = (config.monitoredServices?.apps || [])
      .filter(a => ARR_API_VERSION[a.name] && a.port && !handled.includes(a.name));
    if (apps.length === 0) return null;

    let acted = null;
    for (const app of apps) {
      if (state.monitoredApps?.[app.name]?.manuallyStopped) { handled.push(app.name); continue; }
      let result;
      try {
        result = await this.updateArrApp(app, hostname);
      } catch (err) {
        result = { success: false, message: `**${hostname}**: ${app.name} auto-update threw: ${err.message}` };
      }
      if (!result) continue; // API unreachable now: retry next hour; the app check alerts on its own
      handled.push(app.name);
      if (result.upToDate) continue;
      acted = { app: app.name, at: now.toISOString(), success: !!result.success, message: result.message };
      break;
    }

    await this.updateState({
      arrAutoUpdate: {
        date: today,
        handled,
        lastRun: now.toISOString(),
        history: acted ? [...history, acted].slice(-20) : history
      }
    });
    if (!acted) return null;

    logger.info(`ServerMaintenanceAgent: arr auto-update ${acted.app}: ${acted.success ? 'ok' : 'FAILED'} — ${acted.message.replace(/\n/g, ' | ')}`);
    await this.sendTelegramAlert(
      `*${hostname} auto-update*\n\n${acted.message}`,
      { urgent: !acted.success }
    );
    return acted;
  }

  // --- Cleanup ---

  async performAutoCleanup(config) {
    const cleanup = config.autoCleanup || {};
    const results = [];

    try {
      if (cleanup.journalctl) {
        const output = await this.runSSHCommand('journalctl --vacuum-time=7d 2>&1 | tail -1');
        results.push(`journal: ${output.trim()}`);
      }
    } catch (e) {
      results.push(`journal: error - ${e.message}`);
    }

    try {
      if (cleanup.aptCache) {
        await this.runSSHCommand('apt-get autoclean -y 2>&1 | tail -1');
        results.push('apt autoclean: done');
      }
    } catch (e) {
      results.push(`apt autoclean: error - ${e.message}`);
    }

    try {
      if (cleanup.tmpFiles) {
        const output = await this.runSSHCommand('find /tmp -type f -atime +7 -delete 2>/dev/null; echo "done"');
        results.push(`tmp cleanup: ${output.trim()}`);
      }
    } catch (e) {
      results.push(`tmp cleanup: error - ${e.message}`);
    }

    logger.info(`ServerMaintenanceAgent: Auto-cleanup: ${results.join(', ')}`);
    return results;
  }

  // --- Approvals ---

  /**
   * Ask the owner once, and keep working. The base model's requestApproval sets the
   * agent's status to waiting_approval, and canRun() refuses every run in that state,
   * so an optional "apt upgrade?" question stopped all monitoring of the host. Every
   * hourly run also queued another identical question: goliath had 2,188 pending
   * (2,173 apt_upgrade) and no check, restart or update ran from 2026-10-20 to
   * 2026-11-03. Here a question is queued only if the same one is not already
   * pending (apt_upgrade/docker_prune by action, service_restart per service), and
   * the agent's status is never touched.
   */
  async requestApproval(action, description, data = {}) {
    const key = a => `${a.action}:${a.data?.service || ''}`;
    const wanted = key({ action, data });
    const pending = (this.agentDoc.state?.pendingApprovals || [])
      .find(a => a.status === 'pending' && key(a) === wanted);
    if (pending) return pending;
    const approval = { action, description, requestedAt: new Date(), data, status: 'pending' };
    const SubAgent = this.agentDoc.constructor;
    if (typeof SubAgent?.findByIdAndUpdate === 'function') {
      const updated = await SubAgent.findByIdAndUpdate(
        this.agentDoc._id,
        { $push: { 'state.pendingApprovals': approval } },
        { new: true }
      );
      if (updated?.state) this.agentDoc.state.pendingApprovals = updated.state.pendingApprovals;
    } else {
      (this.agentDoc.state.pendingApprovals ||= []).push(approval);
    }
    logger.info(`ServerMaintenanceAgent: queued approval ${wanted} — ${description}`);
    return approval;
  }

  async queueApprovals(config) {
    const approvalRequired = config.approvalRequired || [];

    // Queue apt upgrade if many updates pending
    if (approvalRequired.includes('apt_upgrade') && this.checkResults.updates?.data?.count > 10) {
      const count = this.checkResults.updates.data.count;
      await this.requestApproval(
        'apt_upgrade',
        `${count} apt updates available on ${config.hostname}. Run apt-get upgrade?`,
        { updateCount: count }
      );
    }

    // Queue service restart if any watched service is down
    if (approvalRequired.includes('service_restart') && this.checkResults.services) {
      const down = Object.entries(this.checkResults.services.data || {})
        .filter(([, status]) => status !== 'active');
      for (const [svc, status] of down) {
        await this.requestApproval(
          'service_restart',
          `Service ${svc} is ${status} on ${config.hostname}. Restart it?`,
          { service: svc, currentStatus: status }
        );
      }
    }

    // Queue docker prune if configured
    if (approvalRequired.includes('docker_prune') && config.autoCleanup?.dockerPrune) {
      await this.requestApproval(
        'docker_prune',
        `Run docker system prune on ${config.hostname}?`,
        {}
      );
    }
  }

  async onApproved(approval) {
    const action = approval.action;
    const data = approval.data || {};
    const config = this.getConfig();
    const hostname = config.hostname || 'goliath';

    logger.info(`ServerMaintenanceAgent: Executing approved action: ${action}`);

    try {
      const connected = await this.connectSSH();
      if (!connected) {
        logger.error('ServerMaintenanceAgent: Cannot execute approved action - SSH connection failed');
        return;
      }

      let output;
      switch (action) {
        case 'apt_upgrade':
          output = await this.runSSHCommand('DEBIAN_FRONTEND=noninteractive apt-get upgrade -y 2>&1 | tail -5');
          await this.sendTelegramAlert(`*${hostname}*: apt upgrade completed.\n\`\`\`\n${output}\n\`\`\``);
          break;

        case 'service_restart':
          output = await this.runSSHCommand(`systemctl restart ${data.service} && systemctl is-active ${data.service}`);
          await this.sendTelegramAlert(`*${hostname}*: Restarted service \`${data.service}\` — now ${output.trim()}`);
          break;

        case 'reboot':
          await this.sendTelegramAlert(`*${hostname}*: Reboot initiated by approved action.`);
          await this.runSSHCommand('reboot');
          break;

        case 'docker_prune':
          output = await this.runSSHCommand('docker system prune -af 2>&1 | tail -5');
          await this.sendTelegramAlert(`*${hostname}*: Docker prune completed.\n\`\`\`\n${output}\n\`\`\``);
          break;

        default:
          logger.warn(`ServerMaintenanceAgent: Unknown approved action: ${action}`);
      }

      await this.disconnectSSH();
      await this.log('approved_action', { action, data, success: true });

    } catch (error) {
      logger.error(`ServerMaintenanceAgent: Approved action ${action} failed:`, error);
      await this.sendTelegramAlert(`*${hostname}*: Approved action \`${action}\` failed: ${error.message}`);
      await this.disconnectSSH();
    }
  }

  // --- Analysis & Alerts ---

  analyzeResults(checkReport) {
    const alerts = [];
    for (const check of checkReport) {
      if (check.status === 'warning' || check.status === 'critical') {
        for (const issue of (check.issues || [])) {
          alerts.push({ check: check.name, severity: check.status, message: issue });
        }
      }
    }
    return alerts;
  }

  buildAlertMessage(checkReport, alerts, cleanupResult) {
    const config = this.getConfig();
    const hostname = config.hostname || 'goliath';
    const lines = [`*Server Maintenance Report: ${hostname}*\n`];

    // Issues first
    for (const alert of alerts) {
      const icon = alert.severity === 'critical' ? '❌' : '⚠️';
      lines.push(`${icon} *${alert.check}*: ${alert.message}`);
    }

    // Summary of OK checks
    const okChecks = checkReport.filter(c => c.status === 'ok').map(c => c.name);
    if (okChecks.length > 0) {
      lines.push(`\n✅ OK: ${okChecks.join(', ')}`);
    }

    // Uptime
    const upDays = this.checkResults.uptime?.data?.days;
    if (upDays !== undefined) {
      lines.push(`⏱ Uptime: ${upDays} day(s)`);
    }

    // Monitored apps summary
    const appData = this.checkResults.monitoredApps?.data;
    if (appData) {
      const running = Object.entries(appData).filter(([, a]) => a.running);
      const stopped = Object.entries(appData).filter(([, a]) => !a.running && a.manuallyStopped);
      const failed = Object.entries(appData).filter(([, a]) => !a.running && !a.manuallyStopped);

      if (failed.length > 0) {
        lines.push(`\n🔴 Down: ${failed.map(([n]) => n).join(', ')}`);
      }
      if (stopped.length > 0) {
        lines.push(`⏸ Stopped: ${stopped.map(([n]) => n).join(', ')}`);
      }
      lines.push(`🟢 Running: ${running.length}/${Object.keys(appData).length} apps`);

      // ExpressVPN connection info
      const vpn = appData.expressvpn;
      if (vpn?.extra && vpn.running) {
        const connMatch = vpn.extra.match(/Connected to (.+)/i);
        if (connMatch) lines.push(`🔒 VPN: ${connMatch[1]}`);
      }
    }

    // Cleanup
    if (cleanupResult && cleanupResult.length > 0) {
      lines.push(`\n🧹 Cleanup: ${cleanupResult.length} task(s) run`);
    }

    return lines.join('\n');
  }

  /** True when Telegram took the message (sendNotification answers false, it does not throw). */
  async sendTelegramAlert(message, { urgent = false } = {}) {
    try {
      const telegram = this.mainAgent?.interfaces?.get('telegram');
      if (telegram) {
        const sent = await telegram.sendNotification(message, { parse_mode: 'Markdown', urgent });
        if (sent !== false) {
          logger.info('ServerMaintenanceAgent: Telegram alert sent');
          return true;
        }
        logger.warn('ServerMaintenanceAgent: Telegram alert did not go out on the first try');
      } else {
        logger.debug('ServerMaintenanceAgent: Telegram interface not available');
      }
    } catch (error) {
      logger.error('ServerMaintenanceAgent: Failed to send Telegram alert:', error.message);
    }
    return false;
  }

  async handleConnectionFailure() {
    const state = this.getState();
    const failures = (state.consecutiveFailures || 0) + 1;

    await this.updateState({
      lastCheck: new Date().toISOString(),
      consecutiveFailures: failures
    });

    if (failures >= 3) {
      const config = this.getConfig();
      await this.sendTelegramAlert(
        `*${config.hostname || 'goliath'} UNREACHABLE*\n\n` +
        `Failed to connect via SSH for ${failures} consecutive attempts.\n` +
        `Host: ${config.targetHost}`
      );
    }

    await this.log('connection_failure', { consecutiveFailures: failures });
  }
  /**
   * Dynamic intent generation for vector intent system.
   * Returns intents based on configured hostname and monitored apps.
   */
  getIntents() {
    const config = this.getConfig();
    const hostname = config.hostname || 'server';
    const apps = config.monitoredServices?.apps || [];
    const intents = [];

    // General server management intents
    intents.push({
      id: `maintenance_status_${hostname}`,
      name: `${hostname}ServerStatus`,
      description: `Check the status of the ${hostname} server — disk, memory, services, updates`,
      plugin: '_subagent',
      action: 'maintenance_status',
      category: 'system',
      examples: [
        `check ${hostname} status`,
        `how is ${hostname} doing`,
        `${hostname} server health`,
        `is ${hostname} running ok`
      ]
    });

    intents.push({
      id: `maintenance_update_${hostname}`,
      name: `${hostname}AptUpdate`,
      description: `Run apt update and upgrade on the ${hostname} server`,
      plugin: '_subagent',
      action: 'maintenance_apt_upgrade',
      category: 'system',
      examples: [
        `update ${hostname}`,
        `upgrade ${hostname} server`,
        `run apt upgrade on ${hostname}`,
        `install updates on ${hostname}`
      ]
    });

    // Per-app intents
    for (const app of apps) {
      intents.push({
        id: `maintenance_update_${hostname}_${app.name}`,
        name: `${hostname}Update${app.name}`,
        description: `Update or upgrade ${app.name} on the ${hostname} server`,
        plugin: '_subagent',
        action: 'maintenance_update_app',
        category: 'system',
        examples: [
          `update ${app.name} on ${hostname}`,
          `upgrade ${app.name} on the ${hostname} server`,
          `can you update ${app.name} on ${hostname}`,
          `install latest ${app.name} on ${hostname}`
        ],
        params: { appName: app.name, hostname }
      });

      intents.push({
        id: `maintenance_restart_${hostname}_${app.name}`,
        name: `${hostname}Restart${app.name}`,
        description: `Restart the ${app.name} service on the ${hostname} server`,
        plugin: '_subagent',
        action: 'maintenance_restart_app',
        category: 'system',
        examples: [
          `restart ${app.name} on ${hostname}`,
          `reboot ${app.name} on the ${hostname} server`
        ],
        params: { appName: app.name, hostname }
      });

      intents.push({
        id: `maintenance_check_${hostname}_${app.name}`,
        name: `${hostname}Check${app.name}`,
        description: `Check the status and version of ${app.name} on the ${hostname} server`,
        plugin: '_subagent',
        action: 'maintenance_check_app',
        category: 'system',
        examples: [
          `check ${app.name} on ${hostname}`,
          `is ${app.name} running on ${hostname}`,
          `${app.name} status on ${hostname}`
        ],
        params: { appName: app.name, hostname }
      });
    }

    return intents;
  }

  /**
   * Handle a specific command routed from the intent system.
   * @param {string} action - The action to perform
   * @param {object} params - Parameters including appName, hostname
   * @returns {object} - { success, message }
   */
  async handleCommand(action, params = {}) {
    const config = this.getConfig();
    const hostname = config.hostname || 'server';
    const apps = config.monitoredServices?.apps || [];

    try {
      const connected = await this.connectSSH();
      if (!connected) {
        return { success: false, message: `Cannot connect to ${hostname} via SSH` };
      }

      let output, app;

      switch (action) {
        case 'maintenance_status': {
          const uptime = await this.runSSHCommand('uptime -p');
          const disk = await this.runSSHCommand('df -h / | tail -1');
          const mem = await this.runSSHCommand('free -h | head -2');
          const updates = await this.runSSHCommand('apt list --upgradable 2>/dev/null | grep -c upgradable || echo 0');
          await this.disconnectSSH();
          return {
            success: true,
            message: `**${hostname} Status**\nUptime: ${uptime.trim()}\nDisk: ${disk.trim()}\nMemory:\n\`\`\`\n${mem.trim()}\n\`\`\`\nPending updates: ${updates.trim()}`
          };
        }

        case 'maintenance_apt_upgrade':
          output = await this.runSSHCommand('apt-get update -qq 2>&1 && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y 2>&1 | tail -10');
          await this.disconnectSSH();
          return { success: true, message: `**${hostname}** apt upgrade completed:\n\`\`\`\n${output.trim()}\n\`\`\`` };

        case 'maintenance_update_app': {
          app = apps.find(a => a.name.toLowerCase() === (params.appName || '').toLowerCase());
          if (!app) {
            await this.disconnectSSH();
            return { success: false, message: `App "${params.appName}" not found on ${hostname}. Available: ${apps.map(a => a.name).join(', ')}` };
          }

          // Check current status first
          let preStatusCmd = app.statusCmd || `systemctl is-active ${app.unit} 2>/dev/null || echo inactive`;
          if (app.name === 'expressvpn') {
            preStatusCmd = 'expressvpnctl status 2>/dev/null || expressvpn status 2>/dev/null || echo unknown';
          }
          // *arr apps update through their own updater, backup first
          if (ARR_API_VERSION[app.name]) {
            const arrResult = await this.updateArrApp(app, hostname);
            if (arrResult) {
              await this.disconnectSSH();
              return arrResult;
            }
          }

          const preStatus = await this.runSSHCommand(preStatusCmd).catch(() => 'unknown');
          const preVersion = await this.getAppVersion(app) || 'unknown';

          // Check if the app reports a new version available
          // For expressvpn: use expressvpnctl if available (new CLI), ignore legacy binary
          let appStatusCmd = `${app.name} status 2>/dev/null || echo ""`;
          if (app.name === 'expressvpn') {
            appStatusCmd = `expressvpnctl status 2>/dev/null || expressvpn status 2>/dev/null || echo ""`;
          }
          const appStatus = await this.runSSHCommand(appStatusCmd).catch(() => '');
          const cleanStatus = appStatus.replace(/\x1b\[[0-9;]*m/g, '').trim();
          const newVersionAvailable = /new version.*available|update.*available|download.*latest/i.test(cleanStatus);

          let updateOutput;
          if (newVersionAvailable) {
            // App has its own update notification — can't auto-update standalone packages
            // Report the situation clearly instead of pretending apt worked
            updateOutput = `${app.name} reports a new version is available but it requires manual download.\n` +
              `Current version: ${preVersion}\n` +
              `Status: ${cleanStatus}\n` +
              `This app is installed from a standalone .deb package, not apt.`;
            await this.disconnectSSH();
            return {
              success: false,
              message: `**${hostname}**: ${app.name} needs manual update\n\`\`\`\n${updateOutput}\n\`\`\``
            };
          }

          // Try apt update for the specific package
          output = await this.runSSHCommand(`apt-get update -qq 2>&1 && apt-get install --only-upgrade -y ${app.name} 2>&1 | tail -10`);

          // Check if apt actually upgraded anything
          const upgraded = /upgraded|newly installed|Unpacking/.test(output);
          if (upgraded) {
            // Restart the service after a real update
            const rstCmd = app.restartCmd || `systemctl restart ${app.unit}`;
            await this.runSSHCommand(`${rstCmd} 2>&1`).catch(() => {});
          }

          const postVersion = await this.getAppVersion(app) || 'unknown';
          let postStatusCmd = app.statusCmd || `systemctl is-active ${app.unit} 2>/dev/null || echo inactive`;
          if (app.name === 'expressvpn') {
            postStatusCmd = 'expressvpnctl status 2>/dev/null || expressvpn status 2>/dev/null || echo unknown';
          }
          const postStatus = await this.runSSHCommand(postStatusCmd).catch(() => 'unknown');

          await this.disconnectSSH();
          const statusLine = `Status: ${postStatus.replace(/\x1b\[[0-9;]*m/g, '').trim()}`;
          if (upgraded) {
            return { success: true, message: `**${hostname}**: Updated ${app.name} (${preVersion} → ${postVersion})\n${statusLine}` };
          }
          return { success: true, message: `**${hostname}**: ${app.name} is already up to date (${postVersion})\n${statusLine}` };
        }

        case 'maintenance_restart_app':
          app = apps.find(a => a.name.toLowerCase() === (params.appName || '').toLowerCase());
          if (!app) {
            await this.disconnectSSH();
            return { success: false, message: `App "${params.appName}" not found on ${hostname}` };
          }
          const restarted = await this.restartApp(app);
          await this.disconnectSSH();
          return { success: restarted, message: restarted ? `Restarted ${app.name} on ${hostname}` : `Failed to restart ${app.name} on ${hostname}` };

        case 'maintenance_check_app': {
          app = apps.find(a => a.name.toLowerCase() === (params.appName || '').toLowerCase());
          if (!app) {
            await this.disconnectSSH();
            return { success: false, message: `App "${params.appName}" not found on ${hostname}` };
          }
          const chkVersion = await this.getAppVersion(app) || 'unknown';
          // For expressvpn: check both service and connection status
          let chkStatus;
          if (app.name === 'expressvpn') {
            const svcState = await this.runSSHCommand('systemctl is-active expressvpn-service 2>/dev/null || systemctl is-active expressvpn 2>/dev/null || echo inactive');
            const connState = await this.runSSHCommand('expressvpnctl status 2>/dev/null || expressvpn status 2>/dev/null || echo unknown');
            chkStatus = `service: ${svcState.trim()}, ${connState.replace(/\x1b\[[0-9;]*m/g, '').trim()}`;
          } else {
            chkStatus = await this.runSSHCommand(`systemctl is-active ${app.unit} 2>/dev/null || echo inactive`);
            chkStatus = chkStatus.trim();
          }
          await this.disconnectSSH();
          return { success: true, message: `**${app.name}** on ${hostname}: ${chkStatus}, version: ${chkVersion}` };
        }

        case 'maintenance_run_command':
          if (!params.command) {
            await this.disconnectSSH();
            return { success: false, message: 'No command specified' };
          }
          output = await this.runSSHCommand(params.command);
          await this.disconnectSSH();
          return { success: true, message: `**${hostname}**:\n\`\`\`\n${output.trim()}\n\`\`\`` };

        default:
          await this.disconnectSSH();
          return { success: false, message: `Unknown maintenance action: ${action}` };
      }
    } catch (error) {
      try { await this.disconnectSSH(); } catch {}
      return { success: false, message: `${hostname} maintenance error: ${error.message}` };
    }
  }
}

export default ServerMaintenanceAgent;

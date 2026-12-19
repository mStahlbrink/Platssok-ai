// PlatsSök AI Desktop — Built-in Auto-Updater (GitHub Releases via electron-updater)
import { app, Notification } from 'electron';
import updaterPkg from 'electron-updater';
import { compareSemver } from './semver.js';

const { autoUpdater } = updaterPkg;

export const REPO_OWNER = 'mStahlbrink';
export const REPO_NAME = 'Platssok-ai';
export const RELEASES_PAGE_URL = `https://github.com/${REPO_OWNER}/${REPO_NAME}/releases`;
const CHECK_INTERVAL_MS = 30 * 60 * 1000; // Check every 30 minutes

export class AppUpdater {
  constructor({ onStatusChange } = {}) {
    this.onStatusChange = onStatusChange || (() => {});
    this.isPortable = Boolean(process.env.PORTABLE_EXECUTABLE_FILE);
    this.intervalTimer = null;
    this.startupTimer = null;
    this.checking = false;

    this.state = {
      status: 'idle', // idle | checking | available | downloading | downloaded | not-available | error
      currentVersion: app.getVersion() || '4.0.0',
      availableVersion: null,
      progress: 0,
      message: '',
      isPackaged: app.isPackaged,
      isPortable: this.isPortable,
      canAutoInstall: app.isPackaged && !this.isPortable,
      releasesUrl: RELEASES_PAGE_URL,
      lastCheckedAt: null
    };

    if (this.state.canAutoInstall) {
      this._setupAutoUpdaterEvents();
    }
  }

  getState() {
    return { ...this.state };
  }

  _emit(patch) {
    this.state = { ...this.state, ...patch };
    try {
      this.onStatusChange(this.getState());
    } catch {}
  }

  _setupAutoUpdaterEvents() {
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.allowPrerelease = false;

    autoUpdater.on('checking-for-update', () => {
      this._emit({
        status: 'checking',
        message: 'Söker efter uppdateringar på GitHub...'
      });
    });

    autoUpdater.on('update-available', (info) => {
      this._emit({
        status: 'available',
        availableVersion: info?.version || null,
        progress: 0,
        lastCheckedAt: new Date().toISOString(),
        message: `Ny version v${info?.version || ''} hittades — laddar ner automatiskt...`
      });
    });

    autoUpdater.on('download-progress', (prog) => {
      const pct = Math.max(0, Math.min(100, Math.round(prog?.percent || 0)));
      this._emit({
        status: 'downloading',
        progress: pct,
        message: `Laddar ner uppdatering v${this.state.availableVersion || ''} (${pct}%)...`
      });
    });

    autoUpdater.on('update-downloaded', (info) => {
      const ver = info?.version || this.state.availableVersion || '';
      this._emit({
        status: 'downloaded',
        availableVersion: ver,
        progress: 100,
        lastCheckedAt: new Date().toISOString(),
        message: `Uppdatering v${ver} är nedladdad och klar att installera.`
      });
      if (Notification.isSupported()) {
        new Notification({
          title: 'PlatsSök AI — Uppdatering klar',
          body: `Version v${ver} har laddats ner. Klicka på "Starta om & uppdatera" i appen.`
        }).show();
      }
    });

    autoUpdater.on('update-not-available', () => {
      this._emit({
        status: 'not-available',
        availableVersion: null,
        progress: 0,
        lastCheckedAt: new Date().toISOString(),
        message: `Du har redan den senaste versionen (v${this.state.currentVersion}).`
      });
    });

    autoUpdater.on('error', (err) => {
      const raw = String(err?.message || err || 'Okänt fel');
      const friendly = /404|Cannot find latest\.yml|No published versions/i.test(raw)
        ? 'Ingen publicerad uppdatering på GitHub Releases ännu.'
        : /ENOTFOUND|ERR_INTERNET_DISCONNECTED|ETIMEDOUT/i.test(raw)
          ? 'Kunde inte nå GitHub (kontrollera internetanslutningen).'
          : `Uppdateringskontroll misslyckades: ${raw.slice(0, 160)}`;
      this._emit({
        status: 'error',
        lastCheckedAt: new Date().toISOString(),
        message: friendly
      });
    });
  }

  startPeriodicChecks() {
    this.stopPeriodicChecks();
    this.startupTimer = setTimeout(() => {
      this.checkForUpdates({ manual: false }).catch(() => {});
    }, 4500);
    this.intervalTimer = setInterval(() => {
      this.checkForUpdates({ manual: false }).catch(() => {});
    }, CHECK_INTERVAL_MS);
  }

  stopPeriodicChecks() {
    if (this.startupTimer) clearTimeout(this.startupTimer);
    if (this.intervalTimer) clearInterval(this.intervalTimer);
    this.startupTimer = null;
    this.intervalTimer = null;
  }

  async _checkGithubLatestFallback() {
    this._emit({ status: 'checking', message: 'Söker efter senaste versionen på GitHub...' });
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10000);
      const res = await fetch(`https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/releases/latest`, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'PlatsSok-AI-Desktop' },
        signal: controller.signal
      });
      clearTimeout(timer);

      if (res.status === 404) {
        this._emit({
          status: 'not-available',
          lastCheckedAt: new Date().toISOString(),
          message: `Version v${this.state.currentVersion} (ingen GitHub Release publicerad ännu).`
        });
        return this.getState();
      }
      if (!res.ok) throw new Error(`GitHub HTTP ${res.status}`);

      const rel = await res.json();
      const latestVer = String(rel.tag_name || rel.name || '').replace(/^v/i, '');
      const newer = latestVer && compareSemver(latestVer, this.state.currentVersion) > 0;
      if (newer) {
        this._emit({
          status: 'available',
          availableVersion: latestVer,
          lastCheckedAt: new Date().toISOString(),
          message: this.isPortable
            ? `Ny version v${latestVer} finns på GitHub Releases (öppna för att ladda ner portable).`
            : `Ny version v${latestVer} finns på GitHub! Installera via Setup.exe för 1-klicks auto-uppdatering.`
        });
      } else {
        this._emit({
          status: 'not-available',
          availableVersion: null,
          lastCheckedAt: new Date().toISOString(),
          message: `Du har senaste versionen (v${this.state.currentVersion}).`
        });
      }
    } catch (err) {
      this._emit({
        status: 'error',
        lastCheckedAt: new Date().toISOString(),
        message: `Kunde inte kontrollera uppdateringar: ${err.message}`
      });
    }
    return this.getState();
  }

  async checkForUpdates({ manual = false } = {}) {
    if (this.checking) return this.getState();
    this.checking = true;
    try {
      if (this.state.canAutoInstall) {
        await autoUpdater.checkForUpdates();
        return this.getState();
      }
      return await this._checkGithubLatestFallback();
    } catch (err) {
      if (manual) {
        this._emit({
          status: 'error',
          lastCheckedAt: new Date().toISOString(),
          message: `Kunde inte söka efter uppdatering: ${err.message}`
        });
      }
      return this.getState();
    } finally {
      this.checking = false;
    }
  }

  quitAndInstall() {
    if (!this.state.canAutoInstall || this.state.status !== 'downloaded') {
      return { ok: false, reason: 'Ingen nedladdad uppdatering redo.' };
    }
    setImmediate(() => {
      autoUpdater.quitAndInstall(false, true);
    });
    return { ok: true };
  }
}

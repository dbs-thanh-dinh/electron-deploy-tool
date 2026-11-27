// State machine for the in-app update download and manual update checks. Must not import electron so it stays unit-testable.
import type { UpdateCheckResultI, UpdateDownloadProgressI } from './interface';
import { buildUpdateProgressPayload, classifyUpdateError, toTaskbarProgress, withTimeout } from './update-utils';

/** Result of electron-updater's checkForUpdates(); null when the updater is inactive (unpackaged app without dev config). */
export interface IUpdateCheckInfoPort {
  isUpdateAvailable: boolean;
  updateInfo: { version: string };
}

/** The part of electron-updater's autoUpdater this controller uses. */
export interface IUpdaterPort {
  checkForUpdates: () => Promise<IUpdateCheckInfoPort | null>;
  downloadUpdate: () => Promise<unknown>;
}

/** Side effects (IPC to renderers, taskbar, logging) injected from main.ts. */
export interface IUpdateSinkPort {
  broadcast: (channel: string, payload: unknown) => void;
  setTaskbarProgress: (value: number) => void;
  logInfo: (message: string) => void;
  logError: (message: string, error: unknown) => void;
}

export interface IUpdateControllerOptionsPort {
  // Longest a manual check may take before the button is re-enabled with an error
  manualCheckTimeoutMs?: number;
}

const DEFAULT_MANUAL_CHECK_TIMEOUT_MS = 60_000;

export class UpdateController {
  private availableVersion = '';
  private downloadedVersion = '';
  private downloading = false;
  private downloaded = false;
  private manualCheckInProgress = false;
  private readonly manualCheckTimeoutMs: number;

  constructor(
    private readonly updater: IUpdaterPort,
    private readonly sink: IUpdateSinkPort,
    options: IUpdateControllerOptionsPort = {}
  ) {
    this.manualCheckTimeoutMs = options.manualCheckTimeoutMs ?? DEFAULT_MANUAL_CHECK_TIMEOUT_MS;
  }

  /** Records the version announced by update-available. The popup itself is broadcast by the caller. */
  setAvailableVersion(version: string): void {
    this.availableVersion = version;
  }

  /**
   * Periodic or startup check. Skipped while a download is running or after one finished, so a failing
   * background check cannot be mistaken for a download error and cannot reopen the popup mid-download.
   */
  checkForUpdates(): void {
    if (this.downloading || this.downloaded) return;
    this.updater.checkForUpdates().catch((error: unknown) => {
      this.sink.logError('Update check failed', error);
    });
  }

  /**
   * Manual check requested from the About section. Returns the outcome to the caller instead of broadcasting,
   * so only the window that asked shows the result. The state is checked on entry only.
   */
  async checkManually(): Promise<UpdateCheckResultI> {
    if (this.downloading) return { status: 'downloading' };
    if (this.downloaded) return { status: 'downloaded', version: this.downloadedVersion };
    if (this.manualCheckInProgress) return { status: 'busy' };

    this.manualCheckInProgress = true;
    try {
      const result = await withTimeout(
        this.updater.checkForUpdates(),
        this.manualCheckTimeoutMs,
        'Kiểm tra cập nhật quá thời gian. Vui lòng thử lại.'
      );
      if (result == null) return { status: 'disabled' };
      if (!result.isUpdateAvailable) return { status: 'not-available' };
      this.setAvailableVersion(result.updateInfo.version);
      return { status: 'available', version: result.updateInfo.version };
    } catch (error: unknown) {
      this.sink.logError('Manual update check failed', error);
      return { status: 'error', error: classifyUpdateError(error) };
    } finally {
      this.manualCheckInProgress = false;
    }
  }

  /** Called when the user clicks "Tải xuống ngay". Ignored if there is nothing to download or a download is active. */
  startDownload(): void {
    if (this.downloading || this.downloaded || !this.availableVersion) return;
    this.downloading = true;
    this.sink.broadcast('update-download-started', { version: this.availableVersion });
    // electron-updater normally reports failures through the 'error' event (onError) before rejecting.
    // This fallback keeps the state from getting stuck if a version rejects without emitting it.
    this.updater.downloadUpdate().catch((error: unknown) => {
      if (this.downloading) this.onError(error);
    });
  }

  onDownloadProgress(progress: Parameters<typeof buildUpdateProgressPayload>[0]): void {
    const payload: UpdateDownloadProgressI = buildUpdateProgressPayload(progress);
    this.sink.broadcast('update-download-progress', payload);
    this.sink.setTaskbarProgress(toTaskbarProgress(payload.percent));
  }

  onDownloaded(version: string): void {
    this.downloading = false;
    this.downloaded = true;
    this.downloadedVersion = version;
    this.sink.setTaskbarProgress(-1);
    this.sink.logInfo(`Update ${version} downloaded, it will be installed when the app quits`);
    this.sink.broadcast('update-downloaded', { version });
  }

  onError(error: unknown): void {
    this.sink.logError('Auto update failed', error);
    // Errors outside a download (e.g. a background check) are only logged
    if (!this.downloading) return;
    this.downloading = false;
    this.sink.setTaskbarProgress(-1);
    this.sink.broadcast('update-error', classifyUpdateError(error));
  }

  isDownloading(): boolean {
    return this.downloading;
  }

  isDownloaded(): boolean {
    return this.downloaded;
  }
}

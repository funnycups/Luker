import { webview } from '@kit.ArkWeb';
import { abilityAccessCtrl, common } from '@kit.AbilityKit';
import { picker, fileIo } from '@kit.CoreFileKit';
import { photoAccessHelper } from '@kit.MediaLibraryKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import http from '@ohos.net.http';
import {
  captureHeapSnapshot,
  finalizePerformanceTrace,
  getBackendStatus,
  isPerformanceTraceRecording,
  setTraceStateListener,
  startPerformanceTrace,
  stopPerformanceTrace,
} from 'libnode_ctl.so';
import { BackendManager } from '../BackendManager';
import { launchInProcessEarly } from '../BackendLauncher';
import { sampleProcessMemoryBytes } from '../ProcessMemory';
import {
  MemoryPressureEvent,
  ProcessMemoryMetrics,
  RendererRecoveryAction,
  setMemoryPressureListener,
  sharedNativeHealthStore,
} from '../NativeHealthStore';
import { promptAction } from '@kit.ArkUI';
import { listPending, acknowledge, StoredReport } from '../crash/CrashReportStore';
import { buildCrashSummary, isArkWebCrashReason } from '../crash/CrashSummary';
import { exportTo } from '../crash/DiagnosticsExporter';
import { writeArkWebExit } from '../crash/CrashCapture';
import { LastExit } from '../crash/LastExit';
import {
  KeepAliveManager,
  LukerHarmonyBridge,
  openExternalUrlInSystemBrowser,
} from '../KeepAliveManager';
import {
  isAllowedAppOrigin,
  isAuthorizedBridgeCaller,
  nextTrackedMainFrameUrl,
  sanitizeDownloadFileName,
} from '../BridgeSecurityPolicy';
import { ImmersiveManager } from '../ImmersiveManager';
import { DEFAULT_PAGE_BACKGROUND, PAGE_THEME_REPORTER, SafeAreaManager } from '../SafeAreaManager';
import {
  ExternalLinkSettings,
  LinkRoute,
  originOf,
  resolveCaptureOrigin,
  routeNewWindow,
  routeTopLevelNavigation,
} from '../ExternalLinkPolicy';
import { FileSelectionPlan, MediaKind, planFileSelection } from '../FileSelectionPlanner';
import { filterAllowedCameraResources } from '../MediaPermissionPolicy';
import { BusinessError } from '@kit.BasicServicesKit';
import { AppConfig } from '../AppConfig';
import { HttpAuthCredentials, HttpAuthDecision, decideHttpAuth, httpAuthKey } from '../HttpAuth';
import { HttpAuthStore } from '../HttpAuthStore';
import { isLocalBaseUrl, normalizeCustomBaseUrl } from '../EndpointUrl';
import {
  BridgeEndpointInfo,
  buildBridgeEndpointInfo,
  clearedEndpointTargetUrl,
  needsInitialEndpointSetup,
  shouldAutoOpenEndpointDialog,
  shouldStartLocalBackend,
  treatsLoopbackAsLocalRuntime,
} from '../LitePolicy';
import {
  shouldShowEndpointFailureForError,
  shouldShowEndpointFailureForStatus,
} from '../EndpointFailure';
import { RuntimeNotification } from '../RuntimeNotification';
import {
  ACTION_OPEN_ENDPOINT_SETTINGS,
  ACTION_RELOAD_WEBVIEW,
} from '../AppActions';
import {
  WebRecoverySnapshot,
  onPageBeginState,
  onRendererExitedState,
  planReload,
} from '../WebRecoveryState';

const TAG: string = 'luker.Index';
const DOMAIN: number = 0xE1EC;
const BOOT_TIMEOUT_MS: number = 120_000;
const CONFIRM_EXIT_WINDOW_MS: number = 2000;

interface ProbeResult {
  ok: boolean;
  error: string;
}

interface PendingHttpAuthRequest {
  key: string;
  host: string;
  realm: string;
  prefill: HttpAuthCredentials | null;
  handler: HttpAuthHandler;
}

@Entry
@Component
struct Index {
  controller: webview.WebviewController = new webview.WebviewController();
  private bridge: LukerHarmonyBridge = new LukerHarmonyBridge();
  @State serverReady: boolean = false;
  @State startupFailed: boolean = false;
  @State statusMessage: string = '';
  @State webInstanceKey: number = 0;
  @State rendererExited: boolean = false;
  @State rendererExitReason: number = -1;
  @StorageLink('luker.serverUrl') serverUrl: string = AppConfig.resolveBaseUrl();
  @StorageLink('luker.customEndpoint') customEndpoint: boolean = AppConfig.usesCustomEndpoint();
  @StorageLink('luker.pendingAction') @Watch('onPendingAction') pendingAction: string = '';
  // Filled by SafeAreaManager with the system bar and cutout insets; the page
  // paints the theme colour into them instead of letting the system show a white strip.
  @StorageProp('luker.safeTop') safeTopVp: number = 0;
  @StorageProp('luker.safeBottom') safeBottomVp: number = 0;
  @StorageProp('luker.safeLeft') safeLeftVp: number = 0;
  @StorageProp('luker.safeRight') safeRightVp: number = 0;
  @StorageProp('luker.pageBackground') pageBackground: string = DEFAULT_PAGE_BACKGROUND;
  @StorageProp('luker.bottomBackground') bottomBackground: string = DEFAULT_PAGE_BACKGROUND;
  private exporting: boolean = false;
  private crashDialogDone: boolean = false;
  private saveTargets: Map<string, string> = new Map<string, string>();
  private fsHandler: FullScreenExitHandler | null = null;
  private lastExitPressAt: number = 0;
  private popupDialogController: CustomDialogController | null = null;
  private popupDialogToken: number = 0;
  private endpointDialogController: CustomDialogController | null = null;
  private endpointDialogToken: number = 0;
  private httpAuthDialogController: CustomDialogController | null = null;
  private httpAuthDialogToken: number = 0;
  private activeHttpAuthRequest: PendingHttpAuthRequest | null = null;
  private pendingHttpAuthRequests: PendingHttpAuthRequest[] = [];
  private recentHttpAuthAttempts: Map<string, HttpAuthCredentials> = new Map<string, HttpAuthCredentials>();
  private reloadWhenReady: boolean = false;
  private controllerAttached: boolean = false;
  private pageShown: boolean = false;
  private pendingEndpointDialog: boolean = false;
  private endpointFailureShown: boolean = false;
  private pendingEndpointFailureUrl: string = '';
  private startToken: number = 0;
  private heapCaptureInFlight: boolean = false;
  private pendingTraceFinalize: Promise<string> | null = null;
  private captureSequence: number = 0;
  private pageDisappeared: boolean = false;
  private currentMainFrameUrl: string = '';

  private isLite(): boolean {
    return AppConfig.isLiteBuild();
  }

  private needsEndpointSetup(): boolean {
    return needsInitialEndpointSetup(this.isLite(), this.customEndpoint);
  }

  private currentBridgeEndpointInfo(): BridgeEndpointInfo {
    return buildBridgeEndpointInfo(
      this.serverUrl,
      !this.isLite() && !this.customEndpoint,
      this.isLite(),
    );
  }

  aboutToAppear(): void {
    this.pageDisappeared = false;
    this.bridge.onAuthorizePrivilegedCall = () => this.authorizePrivilegedBridgeCall();
    this.bridge.onOpenEndpointSettings = () => this.requestEndpointDialog();
    this.bridge.onReloadWebView = () => this.reloadWeb();
    this.bridge.onGetEndpoint = () => this.currentBridgeEndpointInfo();
    this.bridge.onCaptureHeapSnapshot = () => this.handleCaptureHeapSnapshot();
    this.bridge.onStartPerformanceTrace = () => this.handleStartPerformanceTrace();
    this.bridge.onStopPerformanceTrace = () => this.handleStopPerformanceTrace();
    this.bridge.onIsPerformanceTraceRecording = () => this.handleIsPerformanceTraceRecording();
    this.bridge.onGetNativeHealthSnapshot = () => this.handleGetNativeHealthSnapshot();
    this.bridge.onConsumePendingRendererExit = () => sharedNativeHealthStore.consumePendingRendererExitJson();
    this.bridge.onExportDiagnosticsBundle = () => {
      this.doExport();
    };
    setMemoryPressureListener((event: MemoryPressureEvent) => {
      this.pushNativeHealthEvent(event);
    });
    setTraceStateListener((_savedPath: string) => {
      if (this.isPageLive()) {
        this.notifyDebugCapture('onCaptureStateChanged');
      }
    });
    if (AppConfig.warning().length > 0) {
      promptAction.showToast({
        message: this.res(this.isLite()
          ? $r('app.string.endpoint_config_failed_lite').id
          : $r('app.string.endpoint_config_failed').id)
      });
    }
    const launchAction: string = this.pendingAction;
    if (this.needsEndpointSetup()) {
      this.statusMessage = this.res($r('app.string.endpoint_lite_setup_message').id);
    } else if (this.isLite()) {
      this.statusMessage = this.res($r('app.string.connecting_endpoint').id, '0s');
    } else {
      this.statusMessage = this.res($r('app.string.starting_engine').id, '0s');
    }
    let dialogShown: boolean = false;
    try {
      dialogShown = this.checkPendingCrash();
    } catch (e) {
      hilog.error(DOMAIN, TAG, 'checkPendingCrash failed: %{public}s', JSON.stringify(e));
    }
    if (!dialogShown) {
      this.onPendingAction();
      if (shouldAutoOpenEndpointDialog(this.isLite(), this.customEndpoint, launchAction.length > 0)) {
        this.requestEndpointDialog();
      }
      this.start();
    }
  }

  aboutToDisappear(): void {
    this.pageDisappeared = true;
    setMemoryPressureListener(null);
    setTraceStateListener(null);
  }

  onPageShow(): void {
    this.pageShown = true;
    SafeAreaManager.refresh();
    this.openPendingEndpointDialog();
  }

  onPageHide(): void {
    this.pageShown = false;
  }

  private res(id: number, arg?: string): string {
    const mgr = getContext(this).resourceManager;
    return arg === undefined ? mgr.getStringSync(id) : mgr.getStringSync(id, arg);
  }

  /**
   * Injects the reporter that tells the window which background the page is
   * showing right now, and repeats that on every restyle (theme switch, chat
   * background change), so the system bar strips and icon contrast follow it.
   */
  private reportPageTheme(): void {
    try {
      this.controller.runJavaScript(PAGE_THEME_REPORTER).catch((err: BusinessError) => {
        hilog.warn(DOMAIN, TAG, 'theme reporter injection failed: %{public}s', JSON.stringify(err));
      });
    } catch (e) {
      hilog.warn(DOMAIN, TAG, 'theme reporter injection threw: %{public}s', JSON.stringify(e));
    }
  }

  private crashFilesDir(): string {
    return (getContext(this) as common.UIAbilityContext).filesDir;
  }

  private captureDir(): string {
    return `${this.crashFilesDir()}/cdp`;
  }

  private captureStamp(): string {
    const now: Date = new Date();
    const pad2 = (n: number): string => (n < 10 ? `0${n}` : `${n}`);
    const pad3 = (n: number): string => (n < 10 ? `00${n}` : (n < 100 ? `0${n}` : `${n}`));
    const datePart: string =
      `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}` +
      `-${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}` +
      `-${pad3(now.getMilliseconds())}`;
    this.captureSequence += 1;
    return `${datePart}-${this.captureSequence}`;
  }

  private baseNameOf(filePath: string): string {
    const idx: number = filePath.lastIndexOf('/');
    return idx >= 0 ? filePath.substring(idx + 1) : filePath;
  }

  private formatError(e: Object): string {
    return e instanceof Error ? e.message : String(e);
  }

  private isPageLive(): boolean {
    return !this.pageDisappeared && this.serverReady && this.controllerAttached && !this.rendererExited;
  }

  private currentCaptureOrigin(): string {
    let liveUrl: string = '';
    if (this.controllerAttached) {
      try {
        liveUrl = this.controller.getUrl();
      } catch {
        liveUrl = '';
      }
    }
    return resolveCaptureOrigin(liveUrl, this.serverUrl);
  }

  private authorizePrivilegedBridgeCall(): boolean {
    let liveUrl: string = '';
    let callingFrameUrl: string = '';
    if (this.controllerAttached) {
      try {
        liveUrl = this.controller.getUrl();
      } catch {
        liveUrl = '';
      }
      try {
        callingFrameUrl = this.controller.getLastJavascriptProxyCallingFrameUrl();
      } catch {
        callingFrameUrl = '';
      }
    }
    return isAuthorizedBridgeCaller(
      this.currentMainFrameUrl,
      this.serverUrl,
      liveUrl,
      callingFrameUrl,
    );
  }

  private notifyDebugCapture(fn: string, kind?: string, message?: string): void {
    if (!this.isPageLive()) {
      return;
    }
    let args: string = '';
    if (kind !== undefined) {
      args = message !== undefined
        ? `${JSON.stringify(kind)}, ${JSON.stringify(message)}`
        : JSON.stringify(kind);
    }
    const fnLit: string = JSON.stringify(fn);
    const script: string =
      `(function(){try{if(window.LukerDebugCapture&&typeof window.LukerDebugCapture[${fnLit}]==='function'){window.LukerDebugCapture[${fnLit}](${args});}}catch(e){}})();`;
    try {
      this.controller.runJavaScript(script).catch((err: BusinessError) => {
        hilog.warn(DOMAIN, TAG, 'notifyDebugCapture failed: %{public}s', JSON.stringify(err));
      });
    } catch (e) {
      hilog.warn(DOMAIN, TAG, 'notifyDebugCapture threw: %{public}s', JSON.stringify(e));
    }
  }

  private finalizeActiveTrace(): Promise<string> {
    const promise: Promise<string> = finalizePerformanceTrace().catch((e: Object) => {
      hilog.warn(DOMAIN, TAG, 'finalizePerformanceTrace failed: %{public}s', this.formatError(e));
      return '';
    }).finally(() => {
      if (this.pendingTraceFinalize === promise) {
        this.pendingTraceFinalize = null;
      }
    });
    this.pendingTraceFinalize = promise;
    return promise;
  }

  private handleCaptureHeapSnapshot(): boolean {
    if (this.heapCaptureInFlight) {
      return false;
    }
    this.heapCaptureInFlight = true;
    try {
      const fileName: string = `luker-heap-${this.captureStamp()}.heapsnapshot`;
      const targetPath: string = `${this.captureDir()}/${fileName}`;
      const allowedOrigin: string = this.currentCaptureOrigin();
      captureHeapSnapshot(targetPath, allowedOrigin).then((savedPath: string) => {
        this.heapCaptureInFlight = false;
        this.notifyDebugCapture('onCaptureReady', 'heap');
        this.saveLocalCaptureFile(savedPath, fileName, true);
      }).catch((e: Object) => {
        this.heapCaptureInFlight = false;
        const msg: string = this.formatError(e);
        hilog.error(DOMAIN, TAG, 'captureHeapSnapshot failed: %{public}s', msg);
        this.notifyDebugCapture('onCaptureFailed', 'heap', msg);
      });
      return true;
    } catch (e) {
      this.heapCaptureInFlight = false;
      const msg: string = this.formatError(e as Object);
      hilog.error(DOMAIN, TAG, 'captureHeapSnapshot failed: %{public}s', msg);
      this.notifyDebugCapture('onCaptureFailed', 'heap', msg);
      return false;
    }
  }

  private handleStartPerformanceTrace(): boolean {
    if (isPerformanceTraceRecording()) {
      return false;
    }
    const fileName: string = `luker-trace-${this.captureStamp()}.json`;
    const targetPath: string = `${this.captureDir()}/${fileName}`;
    const allowedOrigin: string = this.currentCaptureOrigin();
    startPerformanceTrace(targetPath, allowedOrigin).then((_savedPath: string) => {
      this.notifyDebugCapture('onCaptureStateChanged');
    }).catch((e: Object) => {
      const msg: string = this.formatError(e);
      hilog.error(DOMAIN, TAG, 'startPerformanceTrace failed: %{public}s', msg);
      this.notifyDebugCapture('onCaptureFailed', 'trace', msg);
    });
    return true;
  }

  private handleStopPerformanceTrace(): boolean {
    if (!isPerformanceTraceRecording()) {
      return false;
    }
    stopPerformanceTrace().then((savedPath: string) => {
      if (savedPath.length > 0) {
        this.notifyDebugCapture('onCaptureReady', 'trace');
        this.saveLocalCaptureFile(savedPath, this.baseNameOf(savedPath), false);
      } else {
        this.notifyDebugCapture('onCaptureStateChanged');
      }
    }).catch((e: Object) => {
      const msg: string = this.formatError(e);
      hilog.error(DOMAIN, TAG, 'stopPerformanceTrace failed: %{public}s', msg);
      this.notifyDebugCapture('onCaptureFailed', 'trace', msg);
    });
    return true;
  }

  private handleIsPerformanceTraceRecording(): boolean {
    return isPerformanceTraceRecording();
  }

  private handleGetNativeHealthSnapshot(): string {
    const memory: ProcessMemoryMetrics = sampleProcessMemoryBytes();
    return sharedNativeHealthStore.buildSnapshotJson(memory.pssBytes, memory.vssBytes);
  }

  private pushNativeHealthEvent(event: MemoryPressureEvent): void {
    if (!this.isPageLive() || !this.pageShown) {
      return;
    }
    const detailJson: string = JSON.stringify(event);
    const script: string =
      `(function(){try{window.dispatchEvent(new CustomEvent('luker:native-health',{detail:${detailJson}}));}catch(e){}})();`;
    try {
      this.controller.runJavaScript(script).catch((err: BusinessError) => {
        hilog.warn(DOMAIN, TAG, 'pushNativeHealthEvent failed: %{public}s', JSON.stringify(err));
      });
    } catch (e) {
      hilog.warn(DOMAIN, TAG, 'pushNativeHealthEvent threw: %{public}s', JSON.stringify(e));
    }
  }

  private async doExport(): Promise<void> {
    if (this.exporting) {
      return;
    }
    this.exporting = true;
    try {
      while (this.pendingTraceFinalize !== null) {
        await this.pendingTraceFinalize;
      }
      await exportTo(getContext(this) as common.UIAbilityContext);
    } catch (e) {
      promptAction.showToast({
        message: this.res($r('app.string.export_failed').id, String(e))
      });
    } finally {
      this.exporting = false;
    }
  }

  /**
   * Shows the crash dialog when the previous run ended abnormally or an
   * unacknowledged report exists. Returns true when the dialog is shown; the
   * backend start then waits for the dialog, so an export captures the crashed
   * run's node logs before a new launch rotates them.
   */
  private checkPendingCrash(): boolean {
    const pending: StoredReport[] = listPending(this.crashFilesDir());
    if (pending.length === 0 && !LastExit.deferBackend) {
      return false;
    }
    let summary: string = '';
    for (let i = 0; i < pending.length; i++) {
      summary += buildCrashSummary(pending[i].body) + '\n\n';
    }
    if (summary.trim().length === 0) {
      summary = this.res($r('app.string.no_crash_report').id);
    }
    promptAction.showDialog({
      title: this.res($r('app.string.crash_dialog_title').id),
      message: this.res($r('app.string.crash_dialog_intro').id) + '\n\n' + summary,
      buttons: [
        { text: this.res($r('app.string.crash_dialog_close').id), color: '#8b93a7' },
        { text: this.res($r('app.string.export_diagnostics').id), color: '#4aa3ff' }
      ]
    }).then(async (result: promptAction.ShowDialogSuccessResponse) => {
      if (result.index === 1) {
        await this.doExport();
      }
      this.finishCrashDialog();
    }).catch(() => {
      this.finishCrashDialog();
    });
    return true;
  }

  private finishCrashDialog(): void {
    if (this.crashDialogDone) {
      return;
    }
    this.crashDialogDone = true;
    // Acknowledge with the current time: a hiAppEvent report for the same
    // crash that arrives later carries an earlier time and stays acknowledged.
    acknowledge(this.crashFilesDir(), Date.now());
    LastExit.deferBackend = false;
    const launchAction: string = this.pendingAction;
    this.start();
    this.onPendingAction();
    if (shouldAutoOpenEndpointDialog(this.isLite(), this.customEndpoint, launchAction.length > 0)) {
      this.requestEndpointDialog();
    }
  }

  async start(): Promise<void> {
    const token: number = ++this.startToken;
    const isLite: boolean = this.isLite();
    const serverUrl: string = this.serverUrl;
    const customEndpoint: boolean = this.customEndpoint;
    if (needsInitialEndpointSetup(isLite, customEndpoint) || serverUrl.trim().length === 0) {
      ImmersiveManager.setKeepScreenOn(false);
      this.serverReady = false;
      this.startupFailed = false;
      this.statusMessage = this.res($r('app.string.endpoint_lite_setup_message').id);
      return;
    }
    const remoteMode: boolean = isLite || customEndpoint;
    const readyLimit: number = remoteMode ? 400 : 500;
    let lastProbeError: string = '';
    this.startupFailed = false;
    this.statusMessage = this.res(
      isLite ? $r('app.string.connecting_endpoint').id : $r('app.string.starting_engine').id, '0s');
    ImmersiveManager.setKeepScreenOn(true);
    const context = getContext(this) as common.UIAbilityContext;
    if (shouldStartLocalBackend(isLite, customEndpoint)) {
      if (getBackendStatusSafe().startsWith('failed:')) {
        BackendManager.resetLaunchState();
      }
      if (!BackendManager.launchAttempted) {
        const launched: boolean = await launchInProcessEarly(context);
        if (token !== this.startToken) {
          return;
        }
        if (!launched && BackendManager.lastLaunchError.length > 0) {
          ImmersiveManager.setKeepScreenOn(false);
          this.startupFailed = true;
          this.statusMessage = this.res($r('app.string.engine_failed').id, BackendManager.lastLaunchError);
          return;
        }
      }
    }
    const targetUrl: string = shouldStartLocalBackend(isLite, customEndpoint)
      ? BackendManager.serverUrl()
      : serverUrl;
    if (shouldStartLocalBackend(isLite, customEndpoint) && this.serverUrl !== targetUrl) {
      this.serverUrl = targetUrl;
    }
    const startedAt: number = Date.now();
    while (Date.now() - startedAt < BOOT_TIMEOUT_MS) {
      if (token !== this.startToken) {
        return;
      }
      const result: ProbeResult = await this.probe(targetUrl, readyLimit);
      if (token !== this.startToken) {
        return;
      }
      if (result.ok) {
        ImmersiveManager.setKeepScreenOn(false);
        this.serverReady = true;
        RuntimeNotification.setServerReady(true);
        return;
      }
      lastProbeError = result.error;
      const secs: number = Math.round((Date.now() - startedAt) / 1000);
      if (remoteMode) {
        let message: string = this.res(
          isLite ? $r('app.string.connecting_endpoint').id : $r('app.string.starting_engine').id,
          `${secs}s`);
        if (lastProbeError.length > 0) {
          message += '\n' + this.res($r('app.string.endpoint_probe_failed').id, lastProbeError);
        }
        this.statusMessage = message;
      } else {
        const status: string = getBackendStatusSafe();
        this.statusMessage =
          this.res($r('app.string.starting_engine').id, `${secs}s`) + '\n' +
          this.res($r('app.string.backend_status').id, status);
        if (status.startsWith('failed:')) {
          ImmersiveManager.setKeepScreenOn(false);
          this.startupFailed = true;
          this.statusMessage = this.res($r('app.string.engine_failed').id, status);
          return;
        }
      }
      await this.sleep(200);
    }
    if (token !== this.startToken) {
      return;
    }
    ImmersiveManager.setKeepScreenOn(false);
    this.startupFailed = true;
    if (remoteMode) {
      let message: string = this.res($r('app.string.endpoint_timeout').id);
      if (lastProbeError.length > 0) {
        message += '\n' + this.res($r('app.string.endpoint_probe_failed').id, lastProbeError);
      }
      this.statusMessage = message;
    } else {
      this.statusMessage = this.res($r('app.string.engine_timeout').id);
    }
  }

  async probe(url: string, readyLimit: number): Promise<ProbeResult> {
    const client = http.createHttp();
    try {
      const resp = await client.request(url, {
        method: http.RequestMethod.GET,
        connectTimeout: 3000,
        readTimeout: 3000,
        usingCache: false
      });
      if (resp.responseCode >= 200 && resp.responseCode < readyLimit) {
        return { ok: true, error: '' };
      }
      return { ok: false, error: `HTTP ${resp.responseCode}` };
    } catch (e) {
      const err: BusinessError = e as BusinessError;
      return { ok: false, error: err.message ? `${err.code}: ${err.message}` : String(e) };
    } finally {
      client.destroy();
    }
  }

  sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve) => setTimeout(() => resolve(), ms));
  }

  private onPendingAction(): void {
    const action: string = this.pendingAction;
    if (action.length === 0) {
      return;
    }
    this.pendingAction = '';
    if (action === ACTION_OPEN_ENDPOINT_SETTINGS) {
      this.requestEndpointDialog();
    } else if (action === ACTION_RELOAD_WEBVIEW) {
      this.reloadWeb();
    }
  }

  private requestEndpointDialog(): void {
    this.pendingEndpointDialog = true;
    this.openPendingEndpointDialog();
  }

  private openPendingEndpointDialog(): void {
    if (!this.pendingEndpointDialog || !this.pageShown) {
      return;
    }
    this.pendingEndpointDialog = false;
    this.openEndpointDialog();
  }

  private recoverySnapshot(): WebRecoverySnapshot {
    return {
      rendererExited: this.rendererExited,
      rendererExitReason: this.rendererExitReason,
      controllerAttached: this.controllerAttached,
      serverReady: this.serverReady,
      webInstanceKey: this.webInstanceKey,
      reloadWhenReady: this.reloadWhenReady,
    };
  }

  private applyRecoverySnapshot(next: WebRecoverySnapshot): void {
    this.rendererExited = next.rendererExited;
    this.rendererExitReason = next.rendererExitReason;
    this.controllerAttached = next.controllerAttached;
    this.webInstanceKey = next.webInstanceKey;
    this.reloadWhenReady = next.reloadWhenReady;
  }

  private handlePermissionRequest(request: PermissionRequest): void {
    const allowed: Array<string> = filterAllowedCameraResources(
      request.getOrigin(),
      this.serverUrl,
      request.getAccessibleResource(),
      this.controller.getUrl(),
    );
    if (allowed.length === 0) {
      request.deny();
      return;
    }
    const context = getContext(this) as common.UIAbilityContext;
    const atManager = abilityAccessCtrl.createAtManager();
    atManager.requestPermissionsFromUser(context, ['ohos.permission.CAMERA'])
      .then((result) => {
        const granted: boolean = result.authResults.length > 0 &&
          result.authResults[0] === abilityAccessCtrl.GrantStatus.PERMISSION_GRANTED;
        if (granted) {
          request.grant(allowed);
        } else {
          request.deny();
        }
      })
      .catch((error: BusinessError) => {
        hilog.error(DOMAIN, TAG, 'Camera permission request failed: %{public}s', error.message);
        request.deny();
      });
  }

  private reloadWeb(): void {
    if (this.needsEndpointSetup()) {
      this.start();
      return;
    }
    const plan = planReload(this.recoverySnapshot());
    if (plan.strategy === 'recreate') {
      this.controller = new webview.WebviewController();
    }
    this.applyRecoverySnapshot(plan.next);
    if (plan.strategy === 'defer' || plan.strategy === 'recreate') {
      return;
    }
    try {
      this.controller.stop();
    } catch (e) {
      hilog.warn(DOMAIN, TAG, 'stop before refresh failed: %{public}s', JSON.stringify(e));
    }
    try {
      this.controller.refresh();
    } catch (e) {
      hilog.error(DOMAIN, TAG, 'refresh failed: %{public}s', JSON.stringify(e));
      try {
        this.controller.loadUrl(this.serverUrl);
      } catch (reloadError) {
        hilog.error(DOMAIN, TAG, 'reload after refresh failure failed: %{public}s',
          JSON.stringify(reloadError));
      }
    }
  }

  private closeEndpointDialog(): void {
    const controller: CustomDialogController | null = this.endpointDialogController;
    this.endpointDialogController = null;
    controller?.close();
  }

  private handleHttpAuthRequest(event: OnHttpAuthRequestEvent): boolean {
    const host: string = event.host.trim();
    const realm: string = event.realm.trim();
    if (host.length === 0) {
      event.handler.cancel();
      return true;
    }
    const key: string = httpAuthKey(host, realm);
    const stored: HttpAuthCredentials | null = HttpAuthStore.load(host, realm);
    const lastAttempted: HttpAuthCredentials | null = this.recentHttpAuthAttempts.get(key) ?? null;
    const decision: HttpAuthDecision = decideHttpAuth(stored, lastAttempted);
    if (decision.useStored && decision.stored !== null) {
      this.recentHttpAuthAttempts.set(key, decision.stored);
      const accepted: boolean = event.handler.confirm(decision.stored.username, decision.stored.password);
      hilog.info(DOMAIN, TAG, 'http auth using stored credentials host=%{public}s accepted=%{public}s',
        host, String(accepted));
      return true;
    }
    if (decision.clearStored) {
      HttpAuthStore.clear(host, realm);
      hilog.info(DOMAIN, TAG, 'http auth stored credentials rejected host=%{public}s', host);
    }
    this.pendingHttpAuthRequests.push({
      key: key,
      host: host,
      realm: realm,
      prefill: decision.prefill,
      handler: event.handler,
    });
    this.showNextHttpAuthDialog();
    return true;
  }

  private showNextHttpAuthDialog(): void {
    if (this.httpAuthDialogController !== null || this.pendingHttpAuthRequests.length === 0) {
      return;
    }
    const request: PendingHttpAuthRequest | undefined = this.pendingHttpAuthRequests.shift();
    if (request === undefined) {
      return;
    }
    const token: number = ++this.httpAuthDialogToken;
    const dialogController: CustomDialogController = new CustomDialogController({
      builder: HttpAuthDialog({
        host: request.host,
        realm: request.realm,
        initialUsername: request.prefill?.username ?? '',
        initialPassword: request.prefill?.password ?? '',
        onLogin: (username: string, password: string) => this.resolveHttpAuth(request, token, username, password),
        onCancel: () => this.cancelHttpAuth(request, token),
        onClosed: () => this.showNextHttpAuthDialog(),
      }),
      autoCancel: false,
      customStyle: true,
    });
    try {
      dialogController.open();
      this.httpAuthDialogController = dialogController;
      this.activeHttpAuthRequest = request;
    } catch (e) {
      hilog.error(DOMAIN, TAG, 'http auth dialog open failed: %{public}s', JSON.stringify(e));
      request.handler.cancel();
      this.showNextHttpAuthDialog();
    }
  }

  private resolveHttpAuth(
    request: PendingHttpAuthRequest,
    token: number,
    username: string,
    password: string,
  ): void {
    if (token !== this.httpAuthDialogToken) {
      return;
    }
    const credentials: HttpAuthCredentials = { username: username, password: password };
    HttpAuthStore.save(request.host, request.realm, credentials);
    this.recentHttpAuthAttempts.set(request.key, credentials);
    const accepted: boolean = request.handler.confirm(username, password);
    hilog.info(DOMAIN, TAG, 'http auth credentials submitted host=%{public}s accepted=%{public}s',
      request.host, String(accepted));
    this.closeHttpAuthDialog();
  }

  private cancelHttpAuth(request: PendingHttpAuthRequest, token: number): void {
    if (token !== this.httpAuthDialogToken) {
      return;
    }
    request.handler.cancel();
    hilog.info(DOMAIN, TAG, 'http auth cancelled by the user host=%{public}s', request.host);
    this.closeHttpAuthDialog();
  }

  private closeHttpAuthDialog(): void {
    const controller: CustomDialogController | null = this.httpAuthDialogController;
    this.httpAuthDialogController = null;
    this.activeHttpAuthRequest = null;
    controller?.close();
  }

  private cancelPendingHttpAuthRequests(): void {
    const active: PendingHttpAuthRequest | null = this.activeHttpAuthRequest;
    const pending: PendingHttpAuthRequest[] = this.pendingHttpAuthRequests;
    this.pendingHttpAuthRequests = [];
    this.closeHttpAuthDialog();
    if (active !== null) {
      active.handler.cancel();
    }
    for (const request of pending) {
      request.handler.cancel();
    }
    this.recentHttpAuthAttempts.clear();
  }

  private openEndpointDialog(): void {
    if (this.endpointDialogController !== null) {
      return;
    }
    this.closePopupDialog();
    const token: number = ++this.endpointDialogToken;
    const dialogController: CustomDialogController = new CustomDialogController({
      builder: EndpointDialog({
        initialUrl: AppConfig.customBaseUrl() ?? '',
        currentUrl: this.serverUrl,
        usesCustom: this.customEndpoint,
        isLite: this.isLite(),
        onSave: (url: string) => this.applyEndpoint(url),
        onReset: () => this.applyEndpoint(null),
        onClose: () => this.closeEndpointDialog(),
        onClosed: () => {
          if (this.endpointDialogToken !== token) {
            return;
          }
          this.endpointDialogController = null;
          const pendingUrl: string = this.pendingEndpointFailureUrl;
          this.pendingEndpointFailureUrl = '';
          if (pendingUrl.length > 0) {
            this.maybeShowEndpointFailure(pendingUrl);
          }
        },
      }),
      autoCancel: true,
      customStyle: true,
    });
    try {
      dialogController.open();
      this.endpointDialogController = dialogController;
    } catch (e) {
      hilog.error(DOMAIN, TAG, 'endpoint dialog open failed: %{public}s', JSON.stringify(e));
      promptAction.showToast({ message: this.res($r('app.string.endpoint_dialog_failed').id) });
    }
  }

  /**
   * Offers endpoint recovery after a main-frame load failure. The dialog is
   * shown once per navigation; a failure that arrives while the endpoint
   * dialog is open is held until that dialog closes.
   */
  private maybeShowEndpointFailure(url: string): void {
    if (!this.customEndpoint || this.endpointFailureShown) {
      return;
    }
    if (this.endpointDialogController !== null) {
      this.pendingEndpointFailureUrl = url;
      return;
    }
    const dialog = promptAction.showDialog({
      title: this.res($r('app.string.endpoint_failure_title').id),
      message: this.res($r('app.string.endpoint_failure_message').id, url),
      buttons: [
        { text: this.res($r('app.string.endpoint_failure_cancel').id), color: '#8b93a7' },
        { text: this.res($r('app.string.endpoint_failure_retry').id), color: '#4aa3ff' },
        { text: this.res($r('app.string.endpoint_failure_switch').id), color: '#4aa3ff' },
      ]
    });
    this.endpointFailureShown = true;
    dialog.then((result: promptAction.ShowDialogSuccessResponse) => {
      if (result.index === 1) {
        this.reloadWeb();
      } else if (result.index === 2) {
        this.endpointFailureShown = false;
        this.openEndpointDialog();
      }
    }).catch((e: BusinessError) => {
      this.endpointFailureShown = false;
      hilog.error(DOMAIN, TAG, 'endpoint failure dialog failed: %{public}d %{public}s', e.code, e.message);
    });
  }

  private applyEndpoint(customBaseUrl: string | null): boolean {
    const isLite: boolean = this.isLite();
    try {
      if (customBaseUrl === null) {
        AppConfig.resetCustomBaseUrl();
      } else {
        AppConfig.saveCustomBaseUrl(customBaseUrl);
      }
    } catch (e) {
      hilog.error(DOMAIN, TAG, 'endpoint save failed: %{public}s', JSON.stringify(e));
      promptAction.showToast({ message: this.res($r('app.string.endpoint_save_failed').id) });
      return false;
    }
    const nextUrl: string = customBaseUrl !== null
      ? customBaseUrl
      : clearedEndpointTargetUrl(isLite, BackendManager.port);
    const nextCustom: boolean = customBaseUrl !== null;
    promptAction.showToast({
      message: this.res(customBaseUrl === null
        ? (isLite ? $r('app.string.endpoint_lite_cleared').id : $r('app.string.endpoint_reset_done').id)
        : $r('app.string.endpoint_saved').id)
    });
    if (nextUrl === this.serverUrl && nextCustom === this.customEndpoint) {
      return true;
    }
    this.startToken += 1;
    this.endpointFailureShown = false;
    this.pendingEndpointFailureUrl = '';
    this.closePopupDialog();
    this.cancelPendingHttpAuthRequests();
    KeepAliveManager.release();
    RuntimeNotification.setServerReady(false);
    RuntimeNotification.setKeepAliveActive(false);
    this.finalizeActiveTrace();
    if (this.controllerAttached) {
      try {
        this.controller.stop();
      } catch {
        // best effort before detaching old controller
      }
      try {
        this.controller.clearHistory();
      } catch {
        // best effort before detaching old controller
      }
      try {
        this.controller.loadUrl('about:blank');
      } catch {
        // best effort before detaching old controller
      }
    }
    this.serverUrl = nextUrl;
    this.customEndpoint = nextCustom;
    this.currentMainFrameUrl = nextTrackedMainFrameUrl(this.currentMainFrameUrl, 'reset');
    this.controller = new webview.WebviewController();
    this.webInstanceKey += 1;
    this.serverReady = false;
    this.startupFailed = false;
    this.controllerAttached = false;
    this.rendererExited = false;
    this.rendererExitReason = -1;
    SafeAreaManager.resetToNativeChrome();
    this.start();
    return true;
  }

  onBackPress(): boolean {
    if (this.fsHandler !== null) {
      this.lastExitPressAt = 0;
      this.fsHandler.exitFullScreen();
      return true;
    }
    if (this.rendererExited) {
      this.confirmExit();
      return true;
    }
    try {
      if (this.controller.accessStep(-1)) {
        this.lastExitPressAt = 0;
        this.controller.backward();
        return true;
      }
    } catch (e) {
      hilog.error(DOMAIN, TAG, 'accessStep failed: %{public}s', JSON.stringify(e));
    }
    this.dispatchBackToWeb();
    return true;
  }

  private dispatchBackToWeb(): void {
    const script = "(function(){try{return (typeof window.__lukerHandleBack === 'function') ? String(window.__lukerHandleBack()) : 'noop';}catch(e){return 'noop';}})();";
    this.controller.runJavaScript(script, (err: BusinessError, result: string) => {
      if (err) {
        hilog.error(DOMAIN, TAG, 'runJavaScript failed: %{public}s', JSON.stringify(err));
      }
      const value = String(result || '').trim().replace(/^"|"$/g, '').toLowerCase();
      if (value === 'consumed') {
        this.lastExitPressAt = 0;
        return;
      }
      this.confirmExit();
    });
  }

  private confirmExit(): void {
    const now: number = Date.now();
    if (this.lastExitPressAt !== 0 && now - this.lastExitPressAt <= CONFIRM_EXIT_WINDOW_MS) {
      const context = getContext(this) as common.UIAbilityContext;
      context.terminateSelf();
      return;
    }
    this.lastExitPressAt = now;
    promptAction.showToast({ message: this.res($r('app.string.press_back_again_to_exit').id) });
  }

  /**
   * Routes page-initiated downloads (the frontend saves backups and exports by
   * clicking an `<a download>` on a blob/data URL) through the ArkWeb download
   * delegate. Without it the download is silently dropped and no save dialog
   * appears. The delegate must be set once the controller is attached to the
   * Web component.
   */
  private setupDownloads(): void {
    const delegate = new webview.WebDownloadDelegate();
    const context = getContext(this) as common.UIAbilityContext;
    delegate.onBeforeDownload((item: webview.WebDownloadItem) => {
      const fileName: string = sanitizeDownloadFileName(item.getSuggestedFileName());
      // The download stays PENDING until start() is called, so it is safe to
      // await the picker first.
      this.pickSavePath(fileName).then((targetUri: string) => {
        if (targetUri.length === 0) {
          item.cancel();
          return;
        }
        this.saveTargets.set(item.getGuid(), targetUri);
        // Download into the app cache, then copy to the user-picked location:
        // ArkWeb always may write its own sandbox, while the picked URI is
        // written through the fd opened with the picker's grant.
        item.start(`${context.cacheDir}/${fileName}`);
      }).catch((e: object) => {
        hilog.error(DOMAIN, TAG, 'download save path failed: %{public}s', JSON.stringify(e));
        item.cancel();
      });
    });
    delegate.onDownloadFinish((item: webview.WebDownloadItem) => {
      const targetUri: string = this.saveTargets.get(item.getGuid()) ?? '';
      this.saveTargets.delete(item.getGuid());
      if (targetUri.length === 0) {
        return;
      }
      this.copyToUserPath(item.getFullPath(), targetUri);
    });
    delegate.onDownloadFailed((item: webview.WebDownloadItem) => {
      this.saveTargets.delete(item.getGuid());
      hilog.error(DOMAIN, TAG, 'download failed: %{public}d', item.getLastErrorCode());
      promptAction.showToast({ message: this.res($r('app.string.download_failed').id) });
    });
    try {
      this.controller.setDownloadDelegate(delegate);
    } catch (e) {
      hilog.error(DOMAIN, TAG, 'setDownloadDelegate failed: %{public}s', JSON.stringify(e));
    }
  }

  private async pickSavePath(fileName: string): Promise<string> {
    const context = getContext(this) as common.UIAbilityContext;
    const options = new picker.DocumentSaveOptions();
    options.newFileNames = [fileName];
    const result: Array<string> = await new picker.DocumentViewPicker(context).save(options);
    if (result.length === 0 || !result[0]) {
      return '';
    }
    return result[0];
  }

  private unlinkBestEffort(path: string): void {
    try {
      fileIo.unlinkSync(path);
    } catch {
      // best effort
    }
  }

  private async saveLocalCaptureFile(
    sourcePath: string,
    fileName: string,
    deleteSource: boolean,
  ): Promise<void> {
    try {
      const targetUri: string = await this.pickSavePath(fileName);
      if (targetUri.length === 0) {
        if (deleteSource) {
          this.unlinkBestEffort(sourcePath);
        }
        return;
      }
      await this.copyToUserPath(sourcePath, targetUri, deleteSource);
    } catch (e) {
      if (deleteSource) {
        this.unlinkBestEffort(sourcePath);
      }
      hilog.error(DOMAIN, TAG, 'saveLocalCaptureFile failed: %{public}s', JSON.stringify(e));
      promptAction.showToast({ message: this.res($r('app.string.download_failed').id) });
    }
  }

  private async copyToUserPath(
    sourcePath: string,
    targetUri: string,
    deleteSource: boolean = true,
  ): Promise<void> {
    let src: fileIo.File | null = null;
    let dst: fileIo.File | null = null;
    try {
      src = fileIo.openSync(sourcePath, fileIo.OpenMode.READ_ONLY);
      dst = fileIo.openSync(targetUri, fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.CREATE);
      await fileIo.copyFile(src.fd, dst.fd);
      promptAction.showToast({ message: this.res($r('app.string.download_saved').id) });
    } catch (e) {
      hilog.error(DOMAIN, TAG, 'download copy failed: %{public}s', JSON.stringify(e));
      promptAction.showToast({ message: this.res($r('app.string.download_failed').id) });
    } finally {
      if (src !== null) {
        try {
          fileIo.closeSync(src);
        } catch {
          // best effort
        }
      }
      if (dst !== null) {
        try {
          fileIo.closeSync(dst);
        } catch {
          // best effort
        }
      }
      if (deleteSource) {
        this.unlinkBestEffort(sourcePath);
      }
    }
  }

  /**
   * Answers a page file-upload request. ArkWeb keeps the file input pending
   * until the result is handed back, so every path, including a cancelled or
   * failed picker, has to call handleFileList.
   */
  private async resolveFileSelection(event: OnShowFileSelectorEvent): Promise<void> {
    let selected: Array<string> = [];
    try {
      const multiple: boolean =
        event.fileSelector.getMode() === FileSelectorMode.FileOpenMultipleMode;
      const plan: FileSelectionPlan = planFileSelection(
        event.fileSelector.getAcceptType(),
        event.fileSelector.getMimeTypes(),
        multiple,
      );
      selected = plan.useMediaPicker
        ? await this.pickMedia(plan)
        : await this.pickDocument(plan);
    } catch (e) {
      hilog.error(DOMAIN, TAG, 'file selection failed: %{public}s', JSON.stringify(e));
    }
    event.result.handleFileList(selected);
  }

  private async pickMedia(plan: FileSelectionPlan): Promise<Array<string>> {
    const options = new photoAccessHelper.PhotoSelectOptions();
    options.MIMEType = mediaMimeType(plan.mediaKind);
    if (plan.maxSelectNumber > 0) {
      options.maxSelectNumber = plan.maxSelectNumber;
    }
    const mediaPicker = new photoAccessHelper.PhotoViewPicker();
    const result: photoAccessHelper.PhotoSelectResult = await mediaPicker.select(options);
    return result.photoUris;
  }

  private async pickDocument(plan: FileSelectionPlan): Promise<Array<string>> {
    const options = new picker.DocumentSelectOptions();
    if (plan.fileSuffixFilters.length > 0) {
      options.fileSuffixFilters = plan.fileSuffixFilters;
    }
    if (plan.maxSelectNumber > 0) {
      options.maxSelectNumber = plan.maxSelectNumber;
    }
    const context = getContext(this) as common.UIAbilityContext;
    const documentPicker = new picker.DocumentViewPicker(context);
    return await documentPicker.select(options);
  }

  /**
   * Answers a page-initiated new-window request. A request with window features
   * belongs to a page that keeps the opened window and talks to it through
   * `window.opener`, so it becomes an in-app dialog. The remaining requests
   * follow the external-link policy.
   */
  private handleNewWindow(event: OnWindowNewExtEvent): void {
    if (event.isUserTrigger !== true) {
      event.handler.setWebController(null);
      return;
    }
    const target: string = event.targetUrl ?? '';
    const openExternally: boolean = ExternalLinkSettings.isOpenExternally();
    // The window-new event exposes no HTTP method, so a form post that opens a new window is not visible here.
    const route: LinkRoute = routeNewWindow(
      target,
      event.isAlert === true,
      originOf(this.serverUrl),
      openExternally,
    );
    hilog.info(DOMAIN, TAG, 'new window: alert=%{public}s policy=%{public}d external=%{public}s route=%{public}d',
      String(event.isAlert), event.navigationPolicy, String(openExternally), route);
    if (route === LinkRoute.SystemBrowser) {
      event.handler.setWebController(null);
      openExternalUrlInSystemBrowser(target);
      return;
    }
    const popupController: webview.WebviewController = new webview.WebviewController();
    let dialogController: CustomDialogController | null = null;
    try {
      this.closePopupDialog();
      const token: number = ++this.popupDialogToken;
      dialogController = new CustomDialogController({
        builder: PopupWebViewDialog({
          popupController: popupController,
          src: '',
          onClosed: () => {
            if (this.popupDialogToken === token) {
              this.popupDialogController = null;
            }
          },
        }),
        autoCancel: false,
        customStyle: true,
      });
      dialogController.open();
      event.handler.setWebController(popupController);
      this.popupDialogController = dialogController;
    } catch (error) {
      if (dialogController !== null) {
        try {
          dialogController.close();
        } catch (closeError) {
          hilog.error(DOMAIN, TAG, 'new window dialog cleanup failed: %{public}s', JSON.stringify(closeError));
        }
      }
      this.popupDialogController = null;
      event.handler.setWebController(null);
      hilog.error(DOMAIN, TAG, 'new window dialog failed: %{public}s', JSON.stringify(error));
    }
  }

  private closePopupDialog(): void {
    const openDialog: CustomDialogController | null = this.popupDialogController;
    this.popupDialogController = null;
    openDialog?.close();
  }

  build() {
    Stack({ alignContent: Alignment.Bottom }) {
      if (this.safeBottomVp > 0) {
        Row()
          .width('100%')
          .height(this.safeBottomVp)
          .backgroundColor(this.bottomBackground)
      }
      Stack() {
      if (this.serverReady) {
        ForEach([this.webInstanceKey], (_key: number) => {
          Web({ src: this.serverUrl, controller: this.controller })
            .width('100%')
            .height('100%')
            .javaScriptAccess(true)
            .domStorageAccess(true)
            .multiWindowAccess(true)
            .allowWindowOpenMethod(true)
            .javaScriptProxy({
              object: this.bridge,
              name: 'LukerHarmony',
              methodList: [
                'setGenerationActive',
                'notifyMessageFinished',
                'setImmersiveModeEnabled',
                'setPageBackgroundColor',
                'setSystemBarsColor',
                'setOpenExternalLinksInBrowser',
                'openExternalUrl',
                'openEndpointSettings',
                'reloadWebView',
                'getEndpoint',
                'writeStartupDiagnostics',
                'captureHeapSnapshot',
                'startPerformanceTrace',
                'stopPerformanceTrace',
                'isPerformanceTraceRecording',
                'getNativeHealthSnapshot',
                'consumePendingRendererExit',
                'exportDiagnosticsBundle',
              ],
              controller: this.controller
            })
            .onLoadIntercept((event) => {
              const request = event.data;
              if (!request.isMainFrame()) {
                return false;
              }
              const target: string = request.getRequestUrl();
              if (!request.isRedirect() && routeTopLevelNavigation(
                target, this.controller.getUrl(), originOf(this.serverUrl),
                ExternalLinkSettings.isOpenExternally(),
              ) === LinkRoute.SystemBrowser) {
                openExternalUrlInSystemBrowser(target);
                return true;
              }
              return false;
            })
            .onWindowNewExt((event) => {
              this.handleNewWindow(event);
            })
            .onControllerAttached(() => {
              this.controllerAttached = true;
              this.setupDownloads();
              if (this.reloadWhenReady) {
                this.reloadWhenReady = false;
                this.reloadWeb();
              }
            })
            // A reload or renderer exit drops the page's generation state and
            // leaves any popup on top of a page that no longer opened it, so the
            // native flags must not outlive it.
            .onPageBegin((event) => {
              this.currentMainFrameUrl = nextTrackedMainFrameUrl(
                this.currentMainFrameUrl,
                'page_begin',
                event ? event.url : '',
              );
              this.closePopupDialog();
              KeepAliveManager.setGenerationActive(false);
              this.endpointFailureShown = false;
              this.pendingEndpointFailureUrl = '';
              const pageBegin = onPageBeginState(this.recoverySnapshot());
              this.applyRecoverySnapshot(pageBegin.next);
              if (pageBegin.recoveredFromExit) {
                acknowledge(this.crashFilesDir(), Date.now());
              }
              this.finalizeActiveTrace().then((savedPath: string) => {
                if (savedPath.length > 0) {
                  this.notifyDebugCapture('onCaptureReady', 'trace');
                  this.saveLocalCaptureFile(savedPath, this.baseNameOf(savedPath), false);
                } else {
                  this.notifyDebugCapture('onCaptureStateChanged');
                }
              });
            })
            .onErrorReceive((event) => {
              if (!event || !event.request.isMainFrame() || this.needsEndpointSetup()) {
                return;
              }
              if (shouldShowEndpointFailureForError(
                event.error.getErrorInfo(),
                true,
              )) {
                this.maybeShowEndpointFailure(event.request.getRequestUrl());
              }
            })
            .onHttpErrorReceive((event) => {
              if (!event || !event.request.isMainFrame() || this.needsEndpointSetup()) {
                return;
              }
              if (shouldShowEndpointFailureForStatus(event.response.getResponseCode(), true)) {
                this.maybeShowEndpointFailure(event.request.getRequestUrl());
              }
            })
            .onHttpAuthRequest((event) => {
              return this.handleHttpAuthRequest(event);
            })
            .onPermissionRequest((event) => {
              if (event && event.request) {
                this.handlePermissionRequest(event.request);
              }
            })
            .onPageEnd((event) => {
              // A finished page proves the accepted credentials work; the next
              // navigation may reuse them without treating them as a failed attempt.
              this.currentMainFrameUrl = nextTrackedMainFrameUrl(
                this.currentMainFrameUrl,
                'page_end',
                event ? event.url : '',
              );
              this.recentHttpAuthAttempts.clear();
              const pageOrigin: string = originOf(event ? event.url : '');
              if (isAllowedAppOrigin(pageOrigin, originOf(this.serverUrl))) {
                this.reportPageTheme();
              }
            })
            .onRenderExited((event) => {
              this.currentMainFrameUrl = nextTrackedMainFrameUrl(this.currentMainFrameUrl, 'reset');
              this.closePopupDialog();
              KeepAliveManager.setGenerationActive(false);
              SafeAreaManager.resetToNativeChrome();
              this.finalizeActiveTrace();
              const reason: number = event ? event.renderExitReason : -1;
              this.applyRecoverySnapshot(onRendererExitedState(this.recoverySnapshot(), reason));
              if (event && isArkWebCrashReason(reason)) {
                writeArkWebExit(this.crashFilesDir(), reason);
              }
              const memory: ProcessMemoryMetrics = sampleProcessMemoryBytes();
              const action: RendererRecoveryAction = sharedNativeHealthStore.recordRendererExit(
                reason,
                memory.pssBytes,
                memory.vssBytes,
                Date.now(),
              );
              if (action === 'auto_reload') {
                this.reloadWeb();
              }
            })
            .onFullScreenEnter((event) => {
              this.fsHandler = event.handler;
            })
            .onFullScreenExit(() => {
              this.fsHandler = null;
            })
            .onShowFileSelector((event) => {
              if (event) {
                this.resolveFileSelection(event);
              }
              return true;
            })
        }, (key: number) => String(key))
        if (this.rendererExited) {
          Column({ space: 16 }) {
            Text($r('app.string.webview_crashed_title'))
              .fontSize(20)
              .fontWeight(FontWeight.Bold)
              .fontColor('#cfd6e4')
              .textAlign(TextAlign.Center)
            Text(this.res($r('app.string.webview_crashed_message').id, String(this.rendererExitReason)))
              .fontSize(13)
              .fontColor('#8b93a7')
              .textAlign(TextAlign.Center)
              .padding({ left: 24, right: 24 })
            Row({ space: 12 }) {
              Button($r('app.string.webview_crashed_reload'))
                .fontSize(13)
                .fontColor('#ffffff')
                .backgroundColor('#4aa3ff')
                .onClick(() => this.reloadWeb())
              Button($r('app.string.export_diagnostics'))
                .fontSize(13)
                .fontColor('#cfd6e4')
                .backgroundColor('#2d333d')
                .onClick(async () => {
                  await this.doExport();
                  acknowledge(this.crashFilesDir(), Date.now());
                })
            }
          }
          .width('100%')
          .height('100%')
          .justifyContent(FlexAlign.Center)
          .backgroundColor('#15171a')
        }
      } else {
        Column({ space: 16 }) {
          Text(this.isLite() ? 'Luker Lite' : 'Luker')
            .fontSize(24)
            .fontWeight(FontWeight.Bold)
            .fontColor('#cfd6e4')
          if (!this.startupFailed && !this.needsEndpointSetup()) {
            LoadingProgress().width(36).height(36).color('#4aa3ff')
          }
          Text(this.statusMessage)
            .fontSize(12)
            .fontColor(this.startupFailed ? '#ff6b6b' : '#8b93a7')
            .textAlign(TextAlign.Center)
            .padding({ left: 24, right: 24 })
          if (this.serverUrl.length > 0) {
            Text(this.serverUrl)
              .fontSize(11)
              .fontColor('#5c6370')
              .textAlign(TextAlign.Center)
              .padding({ left: 24, right: 24 })
          }
          if (this.startupFailed) {
            Row({ space: 12 }) {
              Button($r('app.string.endpoint_failure_retry'))
                .fontSize(13)
                .fontColor('#ffffff')
                .backgroundColor('#4aa3ff')
                .onClick(() => this.start())
              Button($r('app.string.export_diagnostics'))
                .fontSize(13)
                .fontColor('#cfd6e4')
                .backgroundColor('#2d333d')
                .onClick(() => this.doExport())
            }
          }
          if (this.needsEndpointSetup()) {
            Button($r('app.string.endpoint_configure_button'))
              .fontSize(14)
              .fontColor('#ffffff')
              .backgroundColor('#4aa3ff')
              .padding({ left: 20, right: 20, top: 10, bottom: 10 })
              .onClick(() => this.openEndpointDialog())
          } else {
            Button($r('app.string.endpoint_settings'))
              .fontSize(13)
              .fontColor('#4aa3ff')
              .backgroundColor(Color.Transparent)
              .onClick(() => this.openEndpointDialog())
          }
        }
        .width('100%')
        .height('100%')
        .justifyContent(FlexAlign.Center)
        .backgroundColor('#15171a')
      }
      }
      .width('100%')
      .height('100%')
      .padding({
        top: this.safeTopVp,
        bottom: this.safeBottomVp,
        left: this.safeLeftVp,
        right: this.safeRightVp,
      })
    }
    .width('100%')
    .height('100%')
    // Edge to edge: the strips behind the system bars and cutouts are painted
    // with the rendered bar colours reported by the page, so they follow the theme.
    .backgroundColor(this.pageBackground)
    .expandSafeArea(
      [SafeAreaType.SYSTEM],
      [SafeAreaEdge.TOP, SafeAreaEdge.BOTTOM, SafeAreaEdge.START, SafeAreaEdge.END],
    )
  }
}

/**
 * Hosts a page's new window in an app dialog. The page keeps its `window.opener`
 * relation and closes the window from script; the URL bar shows the current
 * address so the page inside stays identifiable. Navigation inside the dialog
 * is not routed.
 */
@CustomDialog
struct PopupWebViewDialog {
  controller?: CustomDialogController;
  popupController: webview.WebviewController = new webview.WebviewController();
  src: string = '';
  onClosed?: () => void;
  @State currentUrl: string = '';

  aboutToAppear(): void {
    this.currentUrl = this.src;
  }

  aboutToDisappear(): void {
    this.onClosed?.();
  }

  build() {
    Column() {
      Row() {
        Text(this.currentUrl)
          .fontSize(12)
          .fontColor('#8b93a7')
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .layoutWeight(1)
        Button('×')
          .fontSize(18)
          .fontColor('#cfd6e4')
          .backgroundColor(Color.Transparent)
          .onClick(() => this.closeDialog())
      }
      .width('100%')
      .height(44)
      .padding({ left: 16, right: 8 })
      .backgroundColor('#232830')

      Web({ src: this.src, controller: this.popupController })
        .width('100%')
        .layoutWeight(1)
        .javaScriptAccess(true)
        .domStorageAccess(true)
        .multiWindowAccess(false)
        .onPageBegin((event) => {
          this.currentUrl = event.url;
        })
        .onWindowExit(() => {
          this.closeDialog();
        })
    }
    .width('85%')
    .height('75%')
    .backgroundColor('#15171a')
    .borderRadius(16)
    .clip(true)
  }

  private closeDialog(): void {
    this.controller?.close();
  }
}

function mediaMimeType(kind: MediaKind): photoAccessHelper.PhotoViewMIMETypes {
  switch (kind) {
    case MediaKind.Image:
      return photoAccessHelper.PhotoViewMIMETypes.IMAGE_TYPE;
    case MediaKind.Video:
      return photoAccessHelper.PhotoViewMIMETypes.VIDEO_TYPE;
    default:
      return photoAccessHelper.PhotoViewMIMETypes.IMAGE_VIDEO_TYPE;
  }
}

/**
 * Collects HTTP authentication credentials for an endpoint. Cancel resolves
 * the pending challenge as cancelled, so the load fails instead of hanging.
 */
@CustomDialog
struct HttpAuthDialog {
  controller?: CustomDialogController;
  host: string = '';
  realm: string = '';
  initialUsername: string = '';
  initialPassword: string = '';
  onLogin?: (username: string, password: string) => void;
  onCancel?: () => void;
  onClosed?: () => void;
  @State username: string = '';
  @State password: string = '';
  private resolved: boolean = false;

  aboutToAppear(): void {
    this.username = this.initialUsername;
    this.password = this.initialPassword;
  }

  aboutToDisappear(): void {
    this.onClosed?.();
  }

  private res(id: number, arg?: string): string {
    const mgr = getContext(this).resourceManager;
    return arg === undefined ? mgr.getStringSync(id) : mgr.getStringSync(id, arg);
  }

  private submit(): void {
    if (this.resolved) {
      return;
    }
    this.resolved = true;
    this.onLogin?.(this.username, this.password);
  }

  private cancel(): void {
    if (this.resolved) {
      return;
    }
    this.resolved = true;
    this.onCancel?.();
  }

  build() {
    Column({ space: 12 }) {
      Text($r('app.string.http_auth_dialog_title'))
        .fontSize(18)
        .fontWeight(FontWeight.Bold)
        .fontColor('#cfd6e4')
        .width('100%')
      Text(this.res($r('app.string.http_auth_dialog_host').id, this.host))
        .fontSize(12)
        .fontColor('#8b93a7')
        .width('100%')
      if (this.realm.length > 0) {
        Text(this.res($r('app.string.http_auth_dialog_realm').id, this.realm))
          .fontSize(12)
          .fontColor('#8b93a7')
          .width('100%')
      }
      Text($r('app.string.http_auth_dialog_message'))
        .fontSize(12)
        .fontColor('#8b93a7')
        .width('100%')
      TextInput({ text: this.username, placeholder: $r('app.string.http_auth_dialog_username_hint') })
        .width('100%')
        .fontColor('#cfd6e4')
        .placeholderColor('#5c6370')
        .backgroundColor('#232830')
        .onChange((value: string) => {
          this.username = value;
        })
      TextInput({ text: this.password, placeholder: $r('app.string.http_auth_dialog_password_hint') })
        .width('100%')
        .type(InputType.Password)
        .fontColor('#cfd6e4')
        .placeholderColor('#5c6370')
        .backgroundColor('#232830')
        .onChange((value: string) => {
          this.password = value;
        })
      Row({ space: 8 }) {
        Button($r('app.string.http_auth_dialog_cancel'))
          .fontSize(13)
          .fontColor('#8b93a7')
          .backgroundColor(Color.Transparent)
          .onClick(() => this.cancel())
        Button($r('app.string.http_auth_dialog_login'))
          .fontSize(13)
          .fontColor('#ffffff')
          .backgroundColor('#4aa3ff')
          .onClick(() => this.submit())
      }
      .width('100%')
      .justifyContent(FlexAlign.End)
    }
    .width('90%')
    .padding(20)
    .backgroundColor('#1c1f24')
    .borderRadius(16)
  }
}

/**
 * Endpoint selector. The custom field is empty by default; Reset to default is
 * a separate action so an empty field cannot silently change the endpoint.
 */
@CustomDialog
struct EndpointDialog {
  controller?: CustomDialogController;
  initialUrl: string = '';
  currentUrl: string = '';
  usesCustom: boolean = false;
  isLite: boolean = false;
  onSave?: (url: string) => boolean;
  onReset?: () => boolean;
  onClose?: () => void;
  onClosed?: () => void;
  @State input: string = '';
  @State error: string = '';

  aboutToAppear(): void {
    this.input = this.initialUrl;
  }

  aboutToDisappear(): void {
    this.onClosed?.();
  }

  private save(): void {
    if (this.input.trim().length === 0) {
      this.error = this.res($r('app.string.endpoint_required').id);
      return;
    }
    const normalized: string | null = normalizeCustomBaseUrl(this.input);
    if (normalized === null) {
      this.error = this.res($r('app.string.endpoint_invalid_url').id);
      return;
    }
    if (treatsLoopbackAsLocalRuntime(this.isLite) && isLocalBaseUrl(normalized, BackendManager.port)) {
      if (this.onReset?.() === false) {
        return;
      }
      this.onClose?.();
      return;
    }
    if (this.onSave?.(normalized) === false) {
      return;
    }
    this.onClose?.();
  }

  private res(id: number, arg?: string): string {
    const mgr = getContext(this).resourceManager;
    return arg === undefined ? mgr.getStringSync(id) : mgr.getStringSync(id, arg);
  }

  build() {
    Column({ space: 12 }) {
      Text(this.isLite ? $r('app.string.endpoint_lite_dialog_title') : $r('app.string.endpoint_dialog_title'))
        .fontSize(18)
        .fontWeight(FontWeight.Bold)
        .fontColor('#cfd6e4')
        .width('100%')
      Text(this.usesCustom
        ? this.res($r('app.string.endpoint_dialog_current_custom').id, this.currentUrl)
        : this.res(this.isLite
          ? $r('app.string.endpoint_lite_dialog_current_unconfigured').id
          : $r('app.string.endpoint_dialog_current_local').id))
        .fontSize(12)
        .fontColor('#8b93a7')
        .width('100%')
      Text(this.isLite ? $r('app.string.endpoint_lite_dialog_message') : $r('app.string.endpoint_dialog_message'))
        .fontSize(12)
        .fontColor('#8b93a7')
        .width('100%')
      TextInput({ text: this.input, placeholder: $r('app.string.endpoint_dialog_hint') })
        .width('100%')
        .fontColor('#cfd6e4')
        .placeholderColor('#5c6370')
        .backgroundColor('#232830')
        .onChange((value: string) => {
          this.input = value;
          this.error = '';
        })
      if (this.error.length > 0) {
        Text(this.error)
          .fontSize(12)
          .fontColor('#ff6b6b')
          .width('100%')
      }
      Row({ space: 8 }) {
        Button($r('app.string.endpoint_dialog_cancel'))
          .fontSize(13)
          .fontColor('#8b93a7')
          .backgroundColor(Color.Transparent)
          .onClick(() => this.onClose?.())
        if (!this.isLite || this.usesCustom) {
          Button(this.isLite ? $r('app.string.endpoint_lite_dialog_clear') : $r('app.string.endpoint_dialog_reset'))
            .fontSize(13)
            .fontColor('#cfd6e4')
            .backgroundColor('#2d333d')
            .onClick(() => {
              if (this.onReset?.() === false) {
                return;
              }
              this.onClose?.();
            })
        }
        Button($r('app.string.endpoint_dialog_save'))
          .fontSize(13)
          .fontColor('#ffffff')
          .backgroundColor('#4aa3ff')
          .onClick(() => this.save())
      }
      .width('100%')
      .justifyContent(FlexAlign.End)
    }
    .width('90%')
    .padding(20)
    .backgroundColor('#1c1f24')
    .borderRadius(16)
  }
}

function getBackendStatusSafe(): string {
  try {
    return getBackendStatus();
  } catch {
    return 'unavailable';
  }
}

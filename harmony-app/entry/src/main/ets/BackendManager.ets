import BuildProfile from 'BuildProfile';
import { killNode } from 'libnode_ctl.so';
import { DEFAULT_LOCAL_PORT, localBaseUrlForPort } from './EndpointUrl';

export class BackendManager {
  static pid: number = -1;
  static inProcess: boolean = false;
  static dataDir: string = '';
  static entryParams: string = '';
  static launchAttempted: boolean = false;
  static port: number = DEFAULT_LOCAL_PORT;
  static portSelected: boolean = false;
  static lastLaunchError: string = '';

  static serverUrl(): string {
    return localBaseUrlForPort(BackendManager.port);
  }

  static setPid(pid: number): void {
    BackendManager.pid = pid;
    BackendManager.inProcess = false;
  }

  static setInProcess(): void {
    BackendManager.inProcess = true;
    BackendManager.pid = -1;
  }

  static resetLaunchState(): void {
    BackendManager.launchAttempted = false;
    BackendManager.inProcess = false;
    BackendManager.portSelected = false;
  }

  static killBackend(): void {
    const isLite: boolean = BuildProfile.IS_LITE;
    if (isLite || BackendManager.inProcess) {
      return;
    }
    if (BackendManager.pid > 0) {
      try {
        killNode(BackendManager.pid);
      } catch {
        // child already gone
      }
      BackendManager.pid = -1;
    }
  }
}

import { window, display } from '@kit.ArkUI';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { BusinessError } from '@kit.BasicServicesKit';
import {
  AvoidAreaSnapshot,
  DEFAULT_PAGE_BACKGROUND,
  NATIVE_CHROME_BACKGROUND,
  ResolvedDualSystemBarStyle,
  Rgba,
  SafeAreaInsets,
  WindowSizePx,
  computeSafeAreaInsets,
  parseCssColor,
  resolveDualSystemBarStyle,
} from './SafeAreaPolicy';

export { DEFAULT_PAGE_BACKGROUND, NATIVE_CHROME_BACKGROUND, Rgba, parseCssColor };

const TAG: string = 'luker.safearea';
const DOMAIN: number = 0xE1EC;

/** AppStorage keys shared between the ability, this manager and the page. */
export const STORAGE_SAFE_TOP: string = 'luker.safeTop';
export const STORAGE_SAFE_BOTTOM: string = 'luker.safeBottom';
export const STORAGE_SAFE_LEFT: string = 'luker.safeLeft';
export const STORAGE_SAFE_RIGHT: string = 'luker.safeRight';
export const STORAGE_PAGE_BACKGROUND: string = 'luker.pageBackground';
export const STORAGE_BOTTOM_BACKGROUND: string = 'luker.bottomBackground';

/**
 * Injected into app-origin pages so the strips behind the system bars follow
 * the active theme across initial async settings load, theme switches,
 * @import stylesheet loads, color-scheme changes and custom CSS updates.
 * Coalesces rapid mutations on a 120 ms trailing window.
 */
export const PAGE_THEME_REPORTER: string =
  '(function(){' +
  'if(window.__lukerPageThemeHook){window.__lukerPageThemeReport();return;}' +
  'window.__lukerPageThemeHook=true;' +
  'var pending=false;' +
  'var observedStyles=typeof WeakSet==="function"?new WeakSet():null;' +
  'function clampUnit(v){return v<0?0:(v>1?1:v);}' +
  'function parseRgba(c){' +
  'var s=String(c||"").trim();' +
  'var m=s.match(/^rgba?\\(\\s*([0-9.]+)\\s*,\\s*([0-9.]+)\\s*,\\s*([0-9.]+)(?:\\s*,\\s*([0-9.]+))?\\s*\\)$/i);' +
  'if(m){return {r:Number(m[1]),g:Number(m[2]),b:Number(m[3]),a:m[4]===undefined?1:Number(m[4])};}' +
  'var sm=s.match(/^color\\(\\s*srgb\\s+([0-9.eE+-]+)\\s+([0-9.eE+-]+)\\s+([0-9.eE+-]+)(?:\\s*\\/\\s*([0-9.eE+-]+%?))?\\s*\\)$/i);' +
  'if(sm){' +
  'var ar=sm[4];var a=ar===undefined?1:(ar.charAt(ar.length-1)==="%"?Number(ar.slice(0,-1))/100:Number(ar));' +
  'return {r:clampUnit(Number(sm[1]))*255,g:clampUnit(Number(sm[2]))*255,b:clampUnit(Number(sm[3]))*255,a:clampUnit(a)};' +
  '}' +
  'return null;' +
  '}' +
  'function isSendFormDocked(){' +
  'var sf=document.querySelector("#send_form");if(!sf){return false;}' +
  'var scs=getComputedStyle(sf);' +
  'if(scs.display==="none"||scs.visibility==="hidden"){return false;}' +
  'if((parseFloat(scs.marginBottom)||0)>1){return false;}' +
  'var fs=(sf.closest?sf.closest("#form_sheld"):null)||sf.parentElement;' +
  'if(fs&&(parseFloat(getComputedStyle(fs).paddingBottom)||0)>1){return false;}' +
  'return true;' +
  '}' +
  'function resolveCss(v){' +
  'if(!v){return "";}' +
  'if(!document.body){return String(v);}' +
  'var p=document.createElement("span");p.style.color=v;p.style.display="none";' +
  'document.body.appendChild(p);var out=getComputedStyle(p).color;p.remove();return out;' +
  '}' +
  'function sampleBar(selectors,fallback){' +
  'var layers=[];' +
  'for(var i=0;i<selectors.length;i++){' +
  'var s=selectors[i];' +
  'var el=typeof s==="string"?document.querySelector(s):s;' +
  'if(!el){continue;}' +
  'var cs=getComputedStyle(el);' +
  'if(cs.display==="none"||cs.visibility==="hidden"){continue;}' +
  'var parsed=parseRgba(cs.backgroundColor);' +
  'if(!parsed||parsed.a<=0){continue;}' +
  'layers.push(parsed);' +
  '}' +
  'if(layers.length===0){' +
  'if(!fallback){return "";}' +
  'var resolved=resolveCss(fallback);' +
  'var fp=parseRgba(resolved);' +
  'return fp?("rgb("+Math.round(fp.r)+", "+Math.round(fp.g)+", "+Math.round(fp.b)+")"):(resolved||"");' +
  '}' +
  'var acc={r:layers[0].r,g:layers[0].g,b:layers[0].b};' +
  'for(var j=1;j<layers.length;j++){' +
  'var l=layers[j];var a=Math.min(1,Math.max(0,l.a));' +
  'acc={r:l.r*a+acc.r*(1-a),g:l.g*a+acc.g*(1-a),b:l.b*a+acc.b*(1-a)};' +
  '}' +
  'return "rgb("+Math.round(acc.r)+", "+Math.round(acc.g)+", "+Math.round(acc.b)+")";' +
  '}' +
  'function isStyleNode(n){if(!n||n.nodeType!==1){return false;}var t=n.tagName;return t==="STYLE"||t==="LINK";}' +
  'function watchStyleNode(n){' +
  'if(!isStyleNode(n)){return;}' +
  'if(n.tagName==="LINK"&&(!/\\bstylesheet\\b/i.test(n.rel||"")||n.disabled||n.sheet)){return;}' +
  'if(n.tagName==="STYLE"&&n.disabled){return;}' +
  'if(observedStyles){if(observedStyles.has(n)){return;}observedStyles.add(n);}' +
  'n.addEventListener("load",window.__lukerPageThemeReport);' +
  'n.addEventListener("error",window.__lukerPageThemeReport);' +
  '}' +
  'function watchDocumentStyles(){' +
  'var nodes=document.querySelectorAll("style,link[rel~=\'stylesheet\' i]");' +
  'for(var i=0;i<nodes.length;i++){watchStyleNode(nodes[i]);}' +
  '}' +
  'function headMutationAffectsStyle(list){' +
  'var changed=false;' +
  'for(var i=0;i<list.length;i++){' +
  'var m=list[i];' +
  'var tgt=m.target;' +
  'if(isStyleNode(tgt)||(tgt&&isStyleNode(tgt.parentNode))){changed=true;}' +
  'for(var j=0;j<m.addedNodes.length;j++){if(isStyleNode(m.addedNodes[j])){watchStyleNode(m.addedNodes[j]);changed=true;}}' +
  'for(var k=0;k<m.removedNodes.length;k++){if(isStyleNode(m.removedNodes[k])){changed=true;}}' +
  '}' +
  'return changed;' +
  '}' +
  'window.__lukerPageThemeReport=function(){' +
  'if(pending){return;}pending=true;' +
  'setTimeout(function(){pending=false;' +
  'try{' +
  'watchDocumentStyles();' +
  'var bridge=window.LukerHarmony;' +
  'if(!bridge||(!bridge.setSystemBarsColor&&!bridge.setPageBackgroundColor)){return;}' +
  'var rootEl=document.body||document.documentElement;' +
  'var fallback=rootEl?(getComputedStyle(rootEl).getPropertyValue("--SmartThemeBlurTintColor")||"").trim():"";' +
  'var base=[document.documentElement,document.body,"#bg1"];' +
  'var topVisible=false;' +
  'var topCandidates=["#top-bar","#top-settings-holder"];' +
  'for(var t=0;t<topCandidates.length;t++){' +
  'var te=document.querySelector(topCandidates[t]);' +
  'if(!te){continue;}' +
  'var tcs=getComputedStyle(te);' +
  'if(tcs.display!=="none"&&tcs.visibility!=="hidden"){topVisible=true;break;}' +
  '}' +
  'var topSel=topVisible?base.concat(["#top-bar","#top-settings-holder"]):base.concat(["#sheld","#chat"]);' +
  'var bottomSel=isSendFormDocked()?base.concat(["#sheld","#form_sheld","#send_form"]):base.concat(["#sheld","#form_sheld"]);' +
  'var topColor=sampleBar(topSel,fallback);' +
  'var bottomColor=sampleBar(bottomSel,topColor||fallback)||topColor;' +
  'if(!topColor){return;}' +
  'if(bridge.setSystemBarsColor){bridge.setSystemBarsColor(String(topColor),String(bottomColor||topColor));}' +
  'else{bridge.setPageBackgroundColor(String(topColor));}' +
  '}catch(e){}' +
  '},120);' +
  '};' +
  'watchDocumentStyles();' +
  'window.__lukerPageThemeReport();' +
  'try{document.addEventListener("DOMContentLoaded",window.__lukerPageThemeReport);}catch(e){}' +
  'try{window.addEventListener("load",window.__lukerPageThemeReport);}catch(e){}' +
  'try{' +
  'var attrMo=new MutationObserver(window.__lukerPageThemeReport);' +
  'if(document.body){attrMo.observe(document.body,{attributes:true,attributeFilter:["class","style"]});}' +
  'if(document.documentElement){attrMo.observe(document.documentElement,{attributes:true,attributeFilter:["class","style"]});}' +
  'if(document.head){' +
  'var headMo=new MutationObserver(function(list){if(headMutationAffectsStyle(list)){window.__lukerPageThemeReport();}});' +
  'headMo.observe(document.head,{childList:true,subtree:true,characterData:true});' +
  '}' +
  '}catch(e){}' +
  'try{window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change",window.__lukerPageThemeReport);}catch(e){}' +
  '})();';

function toAvoidAreaSnapshot(area: window.AvoidArea): AvoidAreaSnapshot {
  return {
    visible: area.visible,
    topRect: {
      left: area.topRect.left,
      top: area.topRect.top,
      width: area.topRect.width,
      height: area.topRect.height,
    },
    bottomRect: {
      left: area.bottomRect.left,
      top: area.bottomRect.top,
      width: area.bottomRect.width,
      height: area.bottomRect.height,
    },
    leftRect: {
      left: area.leftRect.left,
      top: area.leftRect.top,
      width: area.leftRect.width,
      height: area.leftRect.height,
    },
    rightRect: {
      left: area.rightRect.left,
      top: area.rightRect.top,
      width: area.rightRect.width,
      height: area.rightRect.height,
    },
  };
}

/**
 * Keeps the window edge to edge and tells ArkUI how much of each edge belongs
 * to the system bars and cutouts, so the page can paint the theme colour there
 * while its own content stays clear of them.
 */
export class SafeAreaManager {
  private static mainWindow: window.Window | undefined = undefined;
  private static layoutFullScreen: boolean = false;
  private static immersiveMode: boolean = false;
  private static appliedTopBackground: string = '';
  private static appliedBottomBackground: string = '';
  private static avoidAreaListener: ((options: window.AvoidAreaOptions) => void) | undefined = undefined;
  private static windowSizeListener: (() => void) | undefined = undefined;

  static attach(mainWindow: window.Window): void {
    if (SafeAreaManager.mainWindow !== undefined) {
      SafeAreaManager.detach();
    }
    SafeAreaManager.mainWindow = mainWindow;
    SafeAreaManager.layoutFullScreen = false;
    SafeAreaManager.appliedTopBackground = '';
    SafeAreaManager.appliedBottomBackground = '';
    SafeAreaManager.installListeners(mainWindow);
    SafeAreaManager.applyCurrentStyle();

    mainWindow.setWindowLayoutFullScreen(true).then(() => {
      if (SafeAreaManager.mainWindow !== mainWindow) {
        return;
      }
      SafeAreaManager.layoutFullScreen = true;
      SafeAreaManager.publishInsets();
    }).catch((err: BusinessError) => {
      hilog.error(DOMAIN, TAG, 'setWindowLayoutFullScreen failed: %{public}d %{public}s', err.code, err.message);
      if (SafeAreaManager.mainWindow === mainWindow) {
        SafeAreaManager.layoutFullScreen = false;
        SafeAreaManager.publishInsets();
      }
    });
  }

  static detach(): void {
    const mainWindow: window.Window | undefined = SafeAreaManager.mainWindow;
    const avoidListener = SafeAreaManager.avoidAreaListener;
    const sizeListener = SafeAreaManager.windowSizeListener;
    SafeAreaManager.mainWindow = undefined;
    SafeAreaManager.avoidAreaListener = undefined;
    SafeAreaManager.windowSizeListener = undefined;
    SafeAreaManager.layoutFullScreen = false;
    SafeAreaManager.appliedTopBackground = '';
    SafeAreaManager.appliedBottomBackground = '';
    if (mainWindow === undefined) {
      return;
    }
    if (avoidListener !== undefined) {
      try {
        mainWindow.off('avoidAreaChange', avoidListener);
      } catch (e) {
        hilog.error(DOMAIN, TAG, 'avoidAreaChange unsubscribe failed: %{public}s', JSON.stringify(e));
      }
    }
    if (sizeListener !== undefined) {
      try {
        mainWindow.off('windowSizeChange', sizeListener);
      } catch (e) {
        hilog.error(DOMAIN, TAG, 'windowSizeChange unsubscribe failed: %{public}s', JSON.stringify(e));
      }
    }
  }

  static refresh(): void {
    SafeAreaManager.publishInsets();
  }

  static setImmersiveMode(enabled: boolean): void {
    SafeAreaManager.immersiveMode = enabled;
    if (!enabled) {
      SafeAreaManager.reapplySystemBarColors();
    }
    SafeAreaManager.publishInsets();
  }

  static reapplySystemBarColors(): void {
    SafeAreaManager.appliedTopBackground = '';
    SafeAreaManager.appliedBottomBackground = '';
    SafeAreaManager.applyCurrentStyle();
  }

  /** Restores the strips and bar icons to the native splash/error chrome colour. */
  static resetToNativeChrome(): void {
    SafeAreaManager.setSystemBarsColor(NATIVE_CHROME_BACKGROUND, NATIVE_CHROME_BACKGROUND);
  }

  private static installListeners(mainWindow: window.Window): void {
    const avoidListener = (options: window.AvoidAreaOptions): void => {
      if (options.type === window.AvoidAreaType.TYPE_SYSTEM
        || options.type === window.AvoidAreaType.TYPE_NAVIGATION_INDICATOR
        || options.type === window.AvoidAreaType.TYPE_CUTOUT) {
        SafeAreaManager.publishInsets();
      }
    };
    try {
      mainWindow.on('avoidAreaChange', avoidListener);
      SafeAreaManager.avoidAreaListener = avoidListener;
    } catch (e) {
      hilog.error(DOMAIN, TAG, 'avoidAreaChange subscribe failed: %{public}s', JSON.stringify(e));
    }

    const sizeListener = (): void => {
      SafeAreaManager.publishInsets();
    };
    try {
      mainWindow.on('windowSizeChange', sizeListener);
      SafeAreaManager.windowSizeListener = sizeListener;
    } catch (e) {
      hilog.error(DOMAIN, TAG, 'windowSizeChange subscribe failed: %{public}s', JSON.stringify(e));
    }
  }

  private static resolvePxToVp(mainWindow: window.Window): ((px: number) => number) | null {
    try {
      const uiContext = mainWindow.getUIContext();
      return (px: number): number => uiContext.px2vp(px);
    } catch (uiErr) {
      // UIContext is unavailable until loadContent finishes; use the display
      // backing this window rather than assuming density = 1.
    }
    try {
      const displayId: number | undefined = mainWindow.getWindowProperties().displayId;
      const screen: display.Display = displayId !== undefined
        ? display.getDisplayByIdSync(displayId)
        : display.getDefaultDisplaySync();
      const density: number = screen.densityPixels;
      if (density > 0) {
        return (px: number): number => px / density;
      }
      hilog.error(DOMAIN, TAG, 'invalid display density: %{public}f', density);
    } catch (displayErr) {
      hilog.error(DOMAIN, TAG, 'resolve display density failed: %{public}s', JSON.stringify(displayErr));
    }
    return null;
  }

  private static readAvoidArea(
    mainWindow: window.Window,
    type: window.AvoidAreaType,
    label: string,
  ): AvoidAreaSnapshot | null {
    try {
      return toAvoidAreaSnapshot(mainWindow.getWindowAvoidArea(type));
    } catch (e) {
      hilog.error(DOMAIN, TAG, 'getWindowAvoidArea(%{public}s) failed: %{public}s', label, JSON.stringify(e));
      return null;
    }
  }

  private static readWindowSize(mainWindow: window.Window): WindowSizePx | null {
    try {
      const rect = mainWindow.getWindowProperties().windowRect;
      if (rect.width > 0 && rect.height > 0) {
        return { width: rect.width, height: rect.height };
      }
    } catch (e) {
      hilog.error(DOMAIN, TAG, 'getWindowProperties failed: %{public}s', JSON.stringify(e));
    }
    return null;
  }

  /**
   * Publishes four-edge avoid insets in vp. When full-screen layout has not
   * taken effect, insets stay 0 so ArkUI does not double-pad the content.
   */
  static publishInsets(): void {
    const mainWindow: window.Window | undefined = SafeAreaManager.mainWindow;
    if (mainWindow === undefined) {
      return;
    }
    if (!SafeAreaManager.layoutFullScreen) {
      SafeAreaManager.writeInsets({ top: 0, bottom: 0, left: 0, right: 0 });
      return;
    }
    const pxToVp: ((px: number) => number) | null = SafeAreaManager.resolvePxToVp(mainWindow);
    if (pxToVp === null) {
      return;
    }
    const systemArea: AvoidAreaSnapshot | null =
      SafeAreaManager.readAvoidArea(mainWindow, window.AvoidAreaType.TYPE_SYSTEM, 'TYPE_SYSTEM');
    const indicatorArea: AvoidAreaSnapshot | null = SafeAreaManager.readAvoidArea(
      mainWindow, window.AvoidAreaType.TYPE_NAVIGATION_INDICATOR, 'TYPE_NAVIGATION_INDICATOR');
    const cutoutArea: AvoidAreaSnapshot | null =
      SafeAreaManager.readAvoidArea(mainWindow, window.AvoidAreaType.TYPE_CUTOUT, 'TYPE_CUTOUT');
    const windowSize: WindowSizePx | null = SafeAreaManager.readWindowSize(mainWindow);
    const insets: SafeAreaInsets = computeSafeAreaInsets(
      SafeAreaManager.layoutFullScreen,
      SafeAreaManager.immersiveMode,
      systemArea,
      indicatorArea,
      cutoutArea,
      windowSize,
      pxToVp,
    );
    SafeAreaManager.writeInsets(insets);
  }

  private static writeInsets(insets: SafeAreaInsets): void {
    AppStorage.setOrCreate(STORAGE_SAFE_TOP, insets.top);
    AppStorage.setOrCreate(STORAGE_SAFE_BOTTOM, insets.bottom);
    AppStorage.setOrCreate(STORAGE_SAFE_LEFT, insets.left);
    AppStorage.setOrCreate(STORAGE_SAFE_RIGHT, insets.right);
  }

  /**
   * Called from the page with a single background colour. Mirrors the colour
   * across both top and bottom system bar strips for legacy callers.
   */
  static setPageBackground(cssColor: string): void {
    SafeAreaManager.setSystemBarsColor(cssColor, cssColor);
  }

  /**
   * Called from the page with the rendered top and bottom bar colours so each
   * system bar strip and its icon contrast follow the active theme independently.
   */
  static setSystemBarsColor(topCssColor: string, bottomCssColor: string): void {
    const resolved: ResolvedDualSystemBarStyle | null = resolveDualSystemBarStyle(topCssColor, bottomCssColor);
    if (resolved === null) {
      return;
    }
    SafeAreaManager.applyResolvedStyle(resolved);
  }

  private static applyCurrentStyle(): void {
    const topBackground: string = SafeAreaManager.currentTopBackground();
    const bottomBackground: string = SafeAreaManager.currentBottomBackground(topBackground);
    const resolved: ResolvedDualSystemBarStyle | null =
      resolveDualSystemBarStyle(topBackground, bottomBackground)
        ?? resolveDualSystemBarStyle(DEFAULT_PAGE_BACKGROUND, DEFAULT_PAGE_BACKGROUND);
    if (resolved !== null) {
      SafeAreaManager.applyResolvedStyle(resolved);
    }
  }

  private static applyResolvedStyle(style: ResolvedDualSystemBarStyle): void {
    if (style.topBackgroundHex === SafeAreaManager.appliedTopBackground
      && style.bottomBackgroundHex === SafeAreaManager.appliedBottomBackground) {
      return;
    }
    SafeAreaManager.appliedTopBackground = style.topBackgroundHex;
    SafeAreaManager.appliedBottomBackground = style.bottomBackgroundHex;
    AppStorage.setOrCreate(STORAGE_PAGE_BACKGROUND, style.topBackgroundHex);
    AppStorage.setOrCreate(STORAGE_BOTTOM_BACKGROUND, style.bottomBackgroundHex);
    SafeAreaManager.applySystemBarColors(style.statusBarContentColor, style.navigationBarContentColor);
  }

  private static currentTopBackground(): string {
    const stored: string | undefined = AppStorage.get<string>(STORAGE_PAGE_BACKGROUND);
    return stored ?? DEFAULT_PAGE_BACKGROUND;
  }

  private static currentBottomBackground(fallback: string): string {
    const stored: string | undefined = AppStorage.get<string>(STORAGE_BOTTOM_BACKGROUND);
    return stored ?? fallback;
  }

  private static applySystemBarColors(statusBarContentColor: string, navigationBarContentColor: string): void {
    const mainWindow: window.Window | undefined = SafeAreaManager.mainWindow;
    if (mainWindow === undefined) {
      return;
    }
    const properties: window.SystemBarProperties = {
      statusBarColor: '#00000000',
      navigationBarColor: '#00000000',
      statusBarContentColor: statusBarContentColor,
      navigationBarContentColor: navigationBarContentColor,
    };
    try {
      mainWindow.setWindowSystemBarProperties(properties).catch((err: BusinessError) => {
        hilog.error(DOMAIN, TAG, 'setWindowSystemBarProperties failed: %{public}d %{public}s',
          err.code, err.message);
      });
    } catch (e) {
      hilog.error(DOMAIN, TAG, 'setWindowSystemBarProperties threw: %{public}s', JSON.stringify(e));
    }
  }
}

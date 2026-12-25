/**
 * 启动预置 + 启动层控制器（CSP `script-src 'self'`：必须放 public/ 走外部脚本）。
 *
 * 1. 首帧之前把主题 / 个性化配色 / 界面缩放写到 <html> 上。ThemeProvider 要等
 *    React 挂载后才做同样的事，这段时间默认暗色主题会先按亮色 :root 画一帧白底。
 *    【与 src/components/theme-provider.tsx 的键名、缺省值、解析口径保持一致】
 * 2. 暴露 window.__appSplash：done() 走两段时间轴（入场 → 收束 → 停留 → 淡出），
 *    fail() 显示失败原因与退出按钮。
 *
 * 两段时间轴（与 src-tauri/src/splash/timeline.rs 手工同步）：
 *   入场 1000ms → 收束 600ms → 停留 1000ms → 淡出 220ms
 * 就绪早于入场结束时，收束等入场走完再开始；就绪晚于入场时，入场结束后进入
 * idle 循环（进度线往复 + 方印呼吸），直到 done()。
 *
 * 原生启动窗存在时（window.__FGC_NATIVE_SPLASH__），HTML 层在第一帧后
 * 立即接管并请求 splash_handoff：启动层是纯 HTML/CSS，不依赖主 bundle，
 * 原生窗 220ms 淡出后由 HTML 时间轴继续，主 bundle 可以继续在后台装载。
 * main.tsx 的 splash_handoff 保留为兜底（幂等）。
 */
(function () {
  "use strict";

  var THEME_KEY = "fangcun-theme";
  var PALETTE_KEY = "fangcun-palette";
  var SCALE_KEY = "fangcun-scale";
  var PALETTES = ["caramel", "mono", "forest"];
  var SCALES = [0.5, 0.75, 1, 1.25, 1.5];
  var DEFAULT_THEME = "dark";

  /* 与 Rust splash::timeline 保持一致 */
  var STAGE1_MS = 1000;
  var STAGE2_MS = 600;
  var HOLD_MS = 1000;
  var FADE_MS = 220;
  var STALL_MS = 20000;
  var EXIT_MS = 45000;

  var root = document.documentElement;

  function read(key) {
    try {
      return window.localStorage.getItem(key);
    } catch (error) {
      // 隐私模式 / 存储被禁用：按缺省值继续启动
      return null;
    }
  }

  /**
   * 直接走 Tauri IPC，不依赖 @tauri-apps/api 模块：
   * 交棒必须早于主 bundle（React / App 模块图）完成加载。
   */
  function invokeRaw(command) {
    var internals = window.__TAURI_INTERNALS__;
    if (!internals || typeof internals.invoke !== "function") {
      return false;
    }
    try {
      var pending = internals.invoke(command);
      if (pending && typeof pending.catch === "function") {
        pending.catch(function () {});
      }
      return true;
    } catch (error) {
      return false;
    }
  }

  /* ============ 主题预置（先于首帧） ============ */

  var storedTheme = read(THEME_KEY);
  var theme =
    storedTheme === "dark" || storedTheme === "light" || storedTheme === "system"
      ? storedTheme
      : DEFAULT_THEME;
  var resolvedTheme = theme;
  if (theme === "system") {
    resolvedTheme =
      window.matchMedia &&
      window.matchMedia("(prefers-color-scheme: dark)").matches
        ? "dark"
        : "light";
  }
  root.classList.remove("light", "dark");
  root.classList.add(resolvedTheme);

  var storedPalette = read(PALETTE_KEY);
  root.dataset.palette =
    storedPalette && PALETTES.indexOf(storedPalette) >= 0
      ? storedPalette
      : "caramel";

  var storedScale = Number(read(SCALE_KEY));
  var scale = SCALES.indexOf(storedScale) >= 0 ? storedScale : 1;
  root.style.fontSize = 16 * scale + "px";

  /* ============ 启动层控制器 ============ */

  function initSplash() {
    var splash = document.getElementById("app-splash");
    if (!splash) {
      return;
    }
    var statusEl = document.getElementById("app-splash-status");
    var exitEl = document.getElementById("app-splash-exit");
    var nativeMode = window.__FGC_NATIVE_SPLASH__ === true;

    var leaving = false;
    var failed = false;
    var entered = false;
    var stage2 = false;
    var startedAt = 0;
    // HTML 时间轴是否已开始：第一帧后（或 main.tsx 先执行时）由 beginHtml()
    // 置位。原生窗存在与否都不再等主 bundle —— 启动层是纯 HTML/CSS。
    var htmlStarted = false;
    var donePending = false;
    // 原生交棒只发一次（main.tsx 也会发，Rust 侧幂等）
    var handoffSent = false;

    // 诊断快照（不参与渲染）：需要时可在 WebView 控制台读取
    var debug = {
      nativeMode: nativeMode,
      htmlStarted: false,
      firstFrameMs: 0,
      handoffSent: false,
      donePending: false,
    };
    window.__appSplashDebug = debug;

    var stallTimer = 0;
    var exitTimer = 0;
    var idleTimer = 0;
    var stage2Timer = 0;
    var leaveTimer = 0;

    // 首帧计时（写入诊断日志）：DOM 就绪 → 双 rAF 后即启动层首次绘制
    var timing = {
      domReadyMs: Math.round(performance.now()),
      firstFrameMs: 0,
    };
    window.__appSplashTiming = timing;

    function setStatus(text) {
      if (statusEl) {
        statusEl.textContent = text;
      }
    }

    function clearTimers() {
      window.clearTimeout(stallTimer);
      window.clearTimeout(exitTimer);
      window.clearTimeout(idleTimer);
      window.clearTimeout(stage2Timer);
      window.clearTimeout(leaveTimer);
    }

    function remove() {
      if (splash.parentNode) {
        splash.parentNode.removeChild(splash);
      }
    }

    function startLeave() {
      if (leaving) {
        return;
      }
      leaving = true;
      clearTimers();
      splash.classList.add("is-leaving");
      splash.setAttribute("aria-busy", "false");
      splash.addEventListener("transitionend", remove, { once: true });
      // transitionend 在窗口隐藏 / 动画被禁用时可能不触发，兜底移除
      window.setTimeout(remove, FADE_MS + 180);
    }

    function beginStage2() {
      if (stage2 || leaving || failed) {
        return;
      }
      stage2 = true;
      window.clearTimeout(stallTimer);
      window.clearTimeout(exitTimer);
      window.clearTimeout(idleTimer);
      splash.classList.remove("is-idle");
      splash.classList.add("is-complete");
      setStatus("装载完成，正在进入…");
      leaveTimer = window.setTimeout(startLeave, STAGE2_MS + HOLD_MS);
    }

    /**
     * 请求原生启动窗交棒（220ms 淡出）。启动层首帧即可发：
     * Tauri 的 initialization script 早于页面脚本，正常情况下 IPC 已就绪；
     * 极早期缺失时按 100ms 重试，最多 2s，期间 HTML 时间轴照常推进。
     */
    function requestNativeHandoff() {
      if (handoffSent) {
        return;
      }
      handoffSent = true;
      debug.handoffSent = true;
      var attempts = 0;
      function send() {
        if (invokeRaw("splash_handoff")) {
          timing.nativeHandoffMs = Math.round(performance.now());
          return;
        }
        attempts += 1;
        if (attempts < 20 && !leaving && !failed) {
          window.setTimeout(send, 100);
        }
      }
      send();
    }

    /** HTML 层开始入场（液态方印 + 字标 + 进度线）。
     *  nativeMode 下同时请求 splash_handoff，原生窗 220ms 淡出与入场重叠；
     * 不再等 main.tsx —— 主 bundle 的模块图 / 依赖预打包可能比启动层慢得多。 */
    function beginHtml() {
      if (htmlStarted || leaving || failed) {
        return;
      }
      htmlStarted = true;
      debug.htmlStarted = true;
      splash.classList.remove("is-native");
      // 从原生窗接过来时字标 / 进度提前入场，和原生窗的 220ms 淡出重叠
      if (nativeMode) {
        splash.classList.add("is-handoff");
        requestNativeHandoff();
      }
      splash.classList.add("is-entering");
      startedAt = performance.now();
      idleTimer = window.setTimeout(function () {
        if (!stage2 && !leaving && !failed) {
          splash.classList.add("is-idle");
        }
      }, STAGE1_MS);
      if (donePending) {
        donePending = false;
        debug.donePending = false;
        done();
      }
    }

    function enter() {
      if (entered) {
        return;
      }
      entered = true;
      startedAt = performance.now();
      debug.nativeMode = nativeMode;
      if (failed || leaving) {
        return;
      }
      // 首帧就接管：原生窗存在时也立即开始 HTML 时间轴并请求交棒。
      // 早先这里会等 main.tsx 的 begin()，dev 下依赖预打包 / 模块图转换
      // 会让原生窗在原地停留数十秒。
      beginHtml();
    }

    function done() {
      if (leaving || failed) {
        return;
      }
      if (!htmlStarted) {
        if (nativeMode) {
          // 正常路径下第一帧的 enter() 早已 beginHtml；这里只做兜底：
          // 首帧回调始终没跑（窗口被完全遮挡 / rAF 不回调）时直接淡出，
          // 避免 HTML 层永久覆盖工作台
          if (!donePending) {
            donePending = true;
            debug.donePending = true;
            window.setTimeout(function () {
              if (!htmlStarted && !leaving && !failed) {
                startLeave();
              }
            }, 700);
          }
          return;
        }
        donePending = true;
        debug.donePending = true;
        return;
      }
      if (stage2) {
        return;
      }
      var elapsed = performance.now() - startedAt;
      var wait = Math.max(0, STAGE1_MS - elapsed);
      if (wait <= 0) {
        beginStage2();
      } else {
        stage2Timer = window.setTimeout(beginStage2, wait);
      }
    }

    function fail(reason) {
      if (leaving) {
        return;
      }
      failed = true;
      clearTimers();
      splash.classList.add("is-failed");
      splash.setAttribute("aria-busy", "false");
      setStatus(reason ? "启动失败：" + reason : "启动失败，请重启应用");
      if (exitEl) {
        exitEl.hidden = false;
      }
    }

    if (exitEl) {
      exitEl.addEventListener("click", function () {
        // 逃生口：不依赖前端 bundle，直接走应用命令退出（触发正常退出流程）
        try {
          if (
            window.__TAURI_INTERNALS__ &&
            typeof window.__TAURI_INTERNALS__.invoke === "function"
          ) {
            var pending = window.__TAURI_INTERNALS__.invoke("boot_exit");
            if (pending && typeof pending.catch === "function") {
              pending.catch(function () {});
            }
            return;
          }
        } catch (error) {
          /* 忽略：下面还有兜底 */
        }
        try {
          window.close();
        } catch (error) {
          /* 无 WebView 关闭权限时只能 Alt+F4 */
        }
      });
    }

    stallTimer = window.setTimeout(function () {
      if (!stage2 && !leaving && !failed) {
        setStatus("启动时间较长，请稍候…");
      }
    }, STALL_MS);

    exitTimer = window.setTimeout(function () {
      if (!stage2 && !leaving && !failed) {
        setStatus("启动超时，可退出后重试");
        if (exitEl) {
          exitEl.hidden = false;
        }
      }
    }, EXIT_MS);

    // 第一帧后再启动 CSS 动画：与 JS 时间轴同帧起算，也避开 React 挂载时
    // ThemeProvider 的首次样式重算。
    // 主窗口被原生启动窗完全覆盖时，合成器可能把 rAF 降频甚至不回调；加一个
    // 280ms 定时器兜底，保证「原生窗交棒」不会无限等待。
    var enterFired = false;
    function fireEnter() {
      if (enterFired) {
        return;
      }
      enterFired = true;
      timing.firstFrameMs = Math.round(performance.now());
      debug.firstFrameMs = timing.firstFrameMs;
      enter();
    }
    if (typeof window.requestAnimationFrame === "function") {
      window.requestAnimationFrame(function () {
        window.requestAnimationFrame(fireEnter);
      });
    }
    window.setTimeout(fireEnter, 280);

    window.__appSplash = {
      done: done,
      fail: fail,
      begin: beginHtml,
    };

    // main.tsx 可能先于 DOMContentLoaded 执行，但它此时拿不到 __appSplash；
    // 时间轴统一由上面的首帧回调启动（enter → beginHtml），不再提前交棒，
    // 保证原生窗淡出时 HTML 启动层至少已经排过一帧。
  }

  /**
   * boot.js 在 <head> 里同步执行，此时启动层 DOM 还没解析出来。
   * 不能等 DOMContentLoaded：它会等所有模块脚本（main.tsx / App / CSS）执行完，
   * dev 下依赖预打包或 Tailwind 首次编译可能把 DCL 推迟数十秒，原生窗就只能
   * 一直停在原地。用 MutationObserver 在启动层节点一插入就初始化时间轴。
   */
  function startSplash() {
    if (document.getElementById("app-splash-exit")) {
      initSplash();
      return;
    }
    if (typeof MutationObserver === "function") {
      var observer = new MutationObserver(function () {
        // 退出按钮是启动层最后一个节点：它出现时状态 / 进度 / 方印都已解析完
        if (!document.getElementById("app-splash-exit")) {
          return;
        }
        observer.disconnect();
        initSplash();
      });
      observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
      });
      return;
    }
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", initSplash, { once: true });
    } else {
      initSplash();
    }
  }

  startSplash();
})();

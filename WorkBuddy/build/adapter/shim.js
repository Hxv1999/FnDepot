/*
 * WorkBuddy NAS browser shim.
 *
 * The desktop renderer expects the Electron preload to expose
 * `window.workbuddyDesktop` plus a handful of `__wb*` globals, and it asks the
 * preload for a MessagePort connected to the daemon.  In the NAS build there is
 * no preload, so this script provides the same surface and bridges the
 * MessagePort traffic to the adapter server over WebSocket.
 */
(function () {
  'use strict';

  // LAN HTTP origins (e.g. http://<NAS-IP>:28471) are not secure contexts,
  // so browsers do not expose crypto.randomUUID there.  The renderer calls it
  // directly for loginSessionId and other IDs; without this the login click
  // throws before any request is sent.
  (function ensureRandomUUID() {
    try {
      var c = window.crypto || (window.crypto = {});
      if (typeof c.randomUUID === 'function') return;
      c.randomUUID = function () {
        var b = new Uint8Array(16);
        if (typeof c.getRandomValues === 'function') c.getRandomValues(b);
        else for (var i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
        b[6] = (b[6] & 0x0f) | 0x40;
        b[8] = (b[8] & 0x3f) | 0x80;
        var h = Array.prototype.map.call(b, function (x) {
          return x.toString(16).padStart(2, '0');
        }).join('');
        return h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16) + '-' + h.slice(16, 20) + '-' + h.slice(20);
      };
    } catch (e) {}
  })();

  var APP_VERSION = '5.11.8';
  var pathToken = (location.pathname.split('/')[1] || '');
  var TOKEN = new URLSearchParams(location.search).get('token') || pathToken;
  var WS_BASE = (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/_wb/ws';
  if (TOKEN) WS_BASE += '?token=' + encodeURIComponent(TOKEN);

  function wsUrl(mode) {
    return WS_BASE + (WS_BASE.indexOf('?') >= 0 ? '&' : '?') + 'mode=' + mode;
  }

  function uid() {
    if (crypto && crypto.randomUUID) return crypto.randomUUID();
    return 'wb-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
  }

  function machineId() {
    var key = 'workbuddy.nas.machineId';
    try {
      var v = localStorage.getItem(key);
      if (!v) { v = uid(); localStorage.setItem(key, v); }
      return v;
    } catch (e) { return 'nas-machine'; }
  }

  // -------------------------------------------------------------------------
  // Event bus (preload's `host.events` / `__wbOn` / `ipcRenderer.on`)
  // -------------------------------------------------------------------------
  var hostEventHandlers = new Map();   // event -> Set(handler)
  var wbEventHandlers = new Map();     // channel -> Set(handler)
  var ipcEventHandlers = new Map();    // channel -> Set(handler)
  var wbEventBridgeCallbacks = new Set();

  function addHandler(map, key, handler) {
    if (!map.has(key)) map.set(key, new Set());
    map.get(key).add(handler);
    return function () { map.get(key) && map.get(key).delete(handler); };
  }
  function emit(map, key, payload) {
    var set = map.get(key);
    if (!set) return;
    for (var handler of Array.from(set)) {
      try { handler(payload); } catch (e) { console.error('[wb-shim] event handler failed', key, e); }
    }
  }

  function showAuthBanner(url) {
    window.__wbAuthUrl = url;
    try {
      // Best-effort: the event arrives after the click, so popup blockers may
      // reject this.  The banner stays available either way.
      window.open(url, '_blank', 'noopener,noreferrer');
    } catch (e) {}
    var id = 'wb-auth-banner';
    var old = document.getElementById(id);
    if (old) old.remove();
    var box = document.createElement('div');
    box.id = id;
    box.style.cssText = [
      'position:fixed', 'top:14px', 'left:50%', 'transform:translateX(-50%)',
      'z-index:2147483647', 'max-width:min(720px,92vw)', 'box-sizing:border-box',
      'padding:12px 16px', 'border-radius:10px', 'background:#0f6f5c', 'color:#fff',
      'font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif',
      'box-shadow:0 8px 28px rgba(0,0,0,.28)', 'display:flex', 'gap:12px',
      'align-items:center', 'flex-wrap:wrap'
    ].join(';');
    var text = document.createElement('span');
    text.textContent = 'WorkBuddy 需要登录。若浏览器没有自动打开，请点击右侧按钮完成登录。';
    var link = document.createElement('a');
    link.href = url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = '打开登录页';
    link.style.cssText = 'color:#fff;font-weight:600;text-decoration:underline;white-space:nowrap';
    var close = document.createElement('button');
    close.type = 'button';
    close.textContent = '关闭';
    close.style.cssText = 'margin-left:auto;background:rgba(255,255,255,.16);border:0;color:#fff;padding:4px 10px;border-radius:6px;cursor:pointer';
    close.onclick = function () { box.remove(); };
    box.appendChild(text);
    box.appendChild(link);
    box.appendChild(close);
    document.body.appendChild(box);
  }

  function emitDaemonEvent(channel, result) {
    if (channel === 'authUrlChanged' && result && result.authUrl) showAuthBanner(result.authUrl);
    if (channel === 'wb:event') {
      var event = result && result.event;
      var payload = result && result.payload;
      if (event === 'authUrlChanged' && payload && payload.authUrl) showAuthBanner(payload.authUrl);
      if (typeof event === 'string') {
        for (var cb of Array.from(wbEventBridgeCallbacks)) {
          try { cb(event, payload); } catch (e) { console.error('[wb-shim] event bridge failed', e); }
        }
        emit(wbEventHandlers, event, payload);
        emit(hostEventHandlers, event, payload);
        emit(hostEventHandlers, 'workbuddy:event:' + event, payload);
        emit(ipcEventHandlers, event, payload);
      }
      return;
    }
    emit(wbEventHandlers, channel, result);
    emit(hostEventHandlers, channel, result);
    emit(ipcEventHandlers, channel, result);
  }

  // -------------------------------------------------------------------------
  // Host invoke (preload's `ipcRenderer.invoke('wb:invoke', ...)`)
  // -------------------------------------------------------------------------
  var hostWs = null;
  var hostReady = false;
  var hostSeq = 0;
  var hostPending = new Map();
  var hostQueue = [];

  function ensureHostWs() {
    if (hostWs && (hostWs.readyState === 0 || hostWs.readyState === 1)) return;
    hostReady = false;
    hostWs = new WebSocket(wsUrl('host'));
    hostWs.onopen = function () {
      hostReady = true;
      var q = hostQueue.splice(0);
      for (var item of q) {
        try { hostWs.send(JSON.stringify(item)); } catch (e) { itemReject(item, e); }
      }
    };
    hostWs.onmessage = function (ev) {
      var msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (!msg || typeof msg !== 'object') return;
      if (msg.kind === 'hostResult') {
        var pending = hostPending.get(msg.id);
        if (!pending) return;
        hostPending.delete(msg.id);
        if (msg.ok) pending.resolve(msg.result);
        else pending.reject(new Error(msg.error && msg.error.message ? msg.error.message : 'host invoke failed'));
        return;
      }
      if (msg.kind === 'hostEvent' && msg.envelope) {
        emitDaemonEvent(msg.envelope.channel, msg.envelope.result);
      }
    };
    hostWs.onclose = function () {
      hostReady = false;
      for (var [id, p] of hostPending) {
        p.reject(new Error('host bridge closed'));
        hostPending.delete(id);
      }
    };
    hostWs.onerror = function () { /* onclose handles cleanup */ };
  }

  function itemReject(item, err) {
    var p = hostPending.get(item.id);
    if (p) { hostPending.delete(item.id); p.reject(err); }
  }

  function hostInvoke(channel, context) {
    var args = Array.prototype.slice.call(arguments, 2);
    ensureHostWs();
    var id = 'host-' + (++hostSeq) + '-' + uid();
    return new Promise(function (resolve, reject) {
      hostPending.set(id, { resolve: resolve, reject: reject });
      var msg = { kind: 'hostInvoke', id: id, channel: channel, context: context, args: args };
      var text = JSON.stringify(msg);
      if (hostReady && hostWs && hostWs.readyState === 1) {
        try { hostWs.send(text); } catch (e) { hostPending.delete(id); reject(e); }
      } else {
        hostQueue.push(msg);
      }
    });
  }

  // -------------------------------------------------------------------------
  // Daemon transport (MessagePort <-> WebSocket)
  // -------------------------------------------------------------------------
  function connectDaemonPort(port) {
    var ws = new WebSocket(wsUrl('transport'));
    var sessionId = null;
    var opened = false;
    var closed = false;

    function close(reason) {
      if (closed) return;
      closed = true;
      try { ws.close(); } catch (e) {}
      try { port.postMessage({ sessionId: sessionId || '', kind: 'close', code: 1000, reason: reason || 'transport closed' }); } catch (e) {}
      try { port.close(); } catch (e) {}
    }

    ws.onmessage = function (ev) {
      var msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (!msg || typeof msg !== 'object') return;
      if (msg.kind === 'open') {
        sessionId = msg.sessionId;
        opened = true;
        try { port.postMessage({ sessionId: sessionId, kind: 'open' }); } catch (e) { close('port closed'); }
        return;
      }
      if (!opened) return;
      if (msg.kind === 'message' || msg.kind === 'close' || msg.kind === 'error') {
        try { port.postMessage(msg); } catch (e) { close('port closed'); }
      }
    };
    ws.onclose = function () {
      if (opened) close('daemon bridge closed');
    };
    ws.onerror = function () {
      if (!opened) close('daemon bridge unavailable');
    };
    port.onmessage = function (event) {
      if (closed) return;
      var data = event.data;
      if (!data || typeof data !== 'object') return;
      if (data.kind === 'close') { close('client closed'); return; }
      if (data.kind === 'message') {
        var payload = { kind: 'message' };
        if (data.json !== undefined) payload.json = data.json;
        else if (data.text !== undefined) payload.text = data.text;
        else if (data.binaryBase64 !== undefined) payload.binaryBase64 = data.binaryBase64;
        try {
          if (ws.readyState === 1) ws.send(JSON.stringify(payload));
        } catch (e) { close('send failed'); }
      }
    };
    port.start && port.start();
  }

  window.addEventListener('message', function (event) {
    if (event.source !== window) return;
    var data = event.data;
    if (!data || typeof data !== 'object' || data.type !== 'workbuddy:open-local-daemon-transport-port') return;
    var port = event.ports && event.ports[0];
    if (port) connectDaemonPort(port);
  });

  // -------------------------------------------------------------------------
  // Clipboard / dialog helpers
  // -------------------------------------------------------------------------
  var nativeClipboardReadText = navigator.clipboard && navigator.clipboard.readText ? navigator.clipboard.readText.bind(navigator.clipboard) : null;
  var nativeClipboardWriteText = navigator.clipboard && navigator.clipboard.writeText ? navigator.clipboard.writeText.bind(navigator.clipboard) : null;

  var debug = window.__wbDebug = { openUrls: [], errors: [], clipboard: [] };
  window.addEventListener('error', function (e) {
    debug.errors.push(String(e.message || e.error || 'error'));
  });
  window.addEventListener('unhandledrejection', function (e) {
    debug.errors.push('unhandledrejection: ' + String(e.reason && (e.reason.stack || e.reason.message) || e.reason));
  });

  function clipboardReadText() {
    if (nativeClipboardReadText) return nativeClipboardReadText().catch(function () { return ''; });
    return Promise.resolve('');
  }
  function clipboardWriteText(text) {
    debug.clipboard.push(String(text == null ? '' : text));
    if (nativeClipboardWriteText) {
      return nativeClipboardWriteText(String(text == null ? '' : text)).catch(function () {});
    }
    try {
      var ta = document.createElement('textarea');
      ta.value = String(text == null ? '' : text);
      ta.style.position = 'fixed'; ta.style.left = '-9999px';
      document.body.appendChild(ta); ta.select(); document.execCommand('copy'); ta.remove();
    } catch (e) {}
    return Promise.resolve();
  }
  var nativeWindowOpen = window.open.bind(window);
  window.open = function (url, target, features) {
    debug.openUrls.push(String(url));
    try { return nativeWindowOpen(url, target, features); } catch (e) { debug.errors.push('window.open: ' + e.message); return null; }
  };

  function downloadDataUrl(dataUrl, name) {
    try {
      var a = document.createElement('a');
      a.href = dataUrl;
      a.download = name || 'download';
      document.body.appendChild(a); a.click(); a.remove();
      return true;
    } catch (e) { return false; }
  }

  var currentWindow = {
    minimize: function () { return Promise.resolve(); },
    maximize: function () { return Promise.resolve(); },
    close: function () { window.close(); return Promise.resolve(); },
    isMaximized: function () { return Promise.resolve(false); },
    isFullscreen: function () { return Promise.resolve(!!document.fullscreenElement); },
    isDevToolsOpened: function () { return Promise.resolve(false); },
    setFullscreen: function (flag) {
      try {
        if (flag && document.documentElement.requestFullscreen) return document.documentElement.requestFullscreen().then(function () {});
        if (!flag && document.exitFullscreen) return document.exitFullscreen().catch(function () {});
      } catch (e) {}
      return Promise.resolve();
    },
    saveFileAs: function () { return Promise.resolve(false); },
    printContent: function () { try { window.print(); } catch (e) {} return Promise.resolve(); },
    toggleFullscreen: function () {
      return currentWindow.setFullscreen(!document.fullscreenElement).then(function () { return !!document.fullscreenElement; });
    },
    openStartupAnalysis: function () { return Promise.resolve(); },
    startDrag: function () { return Promise.resolve(); },
    stopDrag: function () { return Promise.resolve(); },
    onMaximizeChange: function (handler) { return function () {}; },
    onFocusChange: function (handler) {
      var on = function () { handler(true); };
      var off = function () { handler(false); };
      window.addEventListener('focus', on); window.addEventListener('blur', off);
      return function () { window.removeEventListener('focus', on); window.removeEventListener('blur', off); };
    },
    onFullscreenChange: function (handler) {
      var fn = function () { handler(!!document.fullscreenElement); };
      document.addEventListener('fullscreenchange', fn);
      return function () { document.removeEventListener('fullscreenchange', fn); };
    },
    onDevToolsOpenedChange: function (handler) { return function () {}; }
  };

  function ipcInvoke(channel) {
    var args = Array.prototype.slice.call(arguments, 1);
    switch (channel) {
      case '__bootstrap': return Promise.resolve({});
      case 'app:getOpenUrlRendererGeneration': return Promise.resolve(0);
      case 'app:consumePendingOpenUrls': return Promise.resolve([]);
      case 'app:consumePendingWechatChatHistoryChips': return Promise.resolve([]);
      case 'app:ackWechatChatHistoryChip': return Promise.resolve(true);
      case 'workbuddy:machineId': return Promise.resolve(machineId());
      case 'workbuddy:network:isOnline': return Promise.resolve(navigator.onLine);
      case 'workbuddy:window:isMaximized': return Promise.resolve(false);
      case 'workbuddy:window:isFullscreen': return Promise.resolve(!!document.fullscreenElement);
      case 'workbuddy:window:isDevToolsOpened': return Promise.resolve(false);
      case 'workbuddy:window:toggleFullscreen': return currentWindow.toggleFullscreen();
      case 'workbuddy:clipboard:readText': return clipboardReadText();
      case 'workbuddy:clipboard:writeText': return clipboardWriteText(args[0]);
      case 'workbuddy:clipboard:readImage': return Promise.resolve(null);
      case 'workbuddy:clipboard:writeImage': return Promise.resolve(true);
      case 'workbuddy:clipboard:write': return clipboardWriteText(args[0] && args[0].text);
      case 'workbuddy:notification:isSupported': return Promise.resolve(typeof Notification !== 'undefined');
      case 'workbuddy:notification:requestRegistration': return Promise.resolve(true);
      case 'workbuddy:notification:send': {
        try {
          var n = args[0] || {};
          if (typeof Notification !== 'undefined') new Notification(n.title || 'WorkBuddy', { body: n.body || '' });
        } catch (e) {}
        return Promise.resolve(true);
      }
      case 'workbuddy:local-model:list': return Promise.resolve([]);
      case 'workbuddy:local-model:llama-status': return Promise.resolve({ ready: false, cpu: '', memoryGB: 0, variant: 'cpu', arch: 'x64' });
      case 'workbuddy:local-model:deployment-plan': return Promise.resolve({});
      case 'workbuddy:local-model:start-download':
      case 'workbuddy:local-model:pause-download':
      case 'workbuddy:local-model:toggle-enabled':
      case 'workbuddy:local-model:start-llama-download':
      case 'workbuddy:local-model:delete-llama':
      case 'workbuddy:local-model:delete-model':
      case 'workbuddy:local-model:set-engine-keep-alive': return Promise.resolve(true);
      case 'workbuddy:renderer:getPerformanceMetrics': return Promise.resolve({});
      case 'workbuddy:window:saveFileAs': return Promise.resolve(false);
      case 'workbuddy:window:printContent': return currentWindow.printContent();
      case 'workbuddy:opener:openUrl':
      case 'workbuddy:opener:openUrlInBrowser': {
        try { window.open(String(args[0] || ''), '_blank', 'noopener,noreferrer'); } catch (e) {}
        return Promise.resolve(true);
      }
      case 'dialog:saveImage': return Promise.resolve(downloadDataUrl(args[0], args[1]));
      case 'workbuddy:local-daemon-transport:port': return Promise.resolve();
      default:
        if (channel === 'wb:invoke') return hostInvoke.apply(null, args);
        return Promise.resolve(null);
    }
  }

  var ipcRenderer = {
    invoke: ipcInvoke,
    send: function (channel) {
      if (channel === 'renderer:ready') console.info('[wb-shim] renderer:ready');
    },
    sendSync: function (channel) {
      if (channel === 'app:getOpenUrlRendererGeneration') return 0;
      if (channel === 'workbuddy:window:isMaximized') return false;
      if (channel === 'workbuddy:window:isFullscreen') return false;
      if (channel === 'workbuddy:window:isDevToolsOpened') return false;
      if (channel === 'workbuddy:host-platform:get-sync') {
        return { platform: 'linux', arch: 'x64', hostArch: 'x64', appVersion: APP_VERSION, configDir: '/data/.workbuddy', isDev: false, probe: { resolvedBy: 'browser' } };
      }
      return null;
    },
    postMessage: function (channel, message, transfer) {
      if (channel === 'workbuddy:local-daemon-transport:port' && transfer && transfer[0]) connectDaemonPort(transfer[0]);
    },
    on: function (channel, listener) { return addHandler(ipcEventHandlers, channel, function (payload) { listener({}, payload); }); },
    once: function (channel, listener) {
      var off = addHandler(ipcEventHandlers, channel, function (payload) { off(); listener({}, payload); });
      return off;
    },
    removeListener: function (channel, listener) {
      var set = ipcEventHandlers.get(channel);
      if (set) set.delete(listener);
    },
    off: function (channel, listener) {
      var set = ipcEventHandlers.get(channel);
      if (set) set.delete(listener);
    }
  };

  var desktopHost = {
    platform: 'linux',
    appVersion: APP_VERSION,
    configDir: '/data/.workbuddy',
    isDev: false,
    machineId: function () { return Promise.resolve(machineId()); },
    network: {
      isOnline: function () { return Promise.resolve(navigator.onLine); },
      onStateChanged: function (handler) {
        var on = function () { handler(true); };
        var off = function () { handler(false); };
        window.addEventListener('online', on); window.addEventListener('offline', off);
        return function () { window.removeEventListener('online', on); window.removeEventListener('offline', off); };
      }
    },
    app: {
      getBootstrapInfo: function () { return Promise.resolve({}); },
      getPendingDisplayLanguageMigration: function () { return Promise.resolve(null); },
      completeDisplayLanguageMigration: function () { return Promise.resolve(); },
      consumePendingOpenUrls: function () { return Promise.resolve([]); },
      consumePendingWechatChatHistoryChips: function () { return Promise.resolve([]); },
      ackWechatChatHistoryChip: function () { return Promise.resolve(true); }
    },
    invoke: function (command, args) { return Promise.resolve(null); },
    events: {
      on: function (event, handler) {
        return addHandler(hostEventHandlers, event, handler);
      }
    },
    window: { getCurrentWindow: function () { return currentWindow; } },
    opener: {
      openUrl: function (url) { try { window.open(String(url), '_blank', 'noopener,noreferrer'); } catch (e) {} return Promise.resolve(true); },
      openUrlInBrowser: function (url) { try { window.open(String(url), '_blank', 'noopener,noreferrer'); } catch (e) {} return Promise.resolve(true); }
    },
    browserData: { clear: function () { return Promise.resolve(); } },
    browserDeviceEmulation: { set: function () { return Promise.resolve(); } },
    localFile: { open: function () { return Promise.resolve(null); } },
    dialog: {
      open: function (options) {
        return new Promise(function (resolve) {
          try {
            var input = document.createElement('input');
            input.type = 'file';
            input.multiple = !!(options && options.properties && options.properties.indexOf('multiSelections') >= 0);
            if (options && options.properties && options.properties.indexOf('openDirectory') >= 0) input.webkitdirectory = true;
            if (options && Array.isArray(options.filters)) {
              var exts = [];
              for (var f of options.filters) if (f && Array.isArray(f.extensions)) exts = exts.concat(f.extensions);
              if (exts.length) input.accept = exts.map(function (e) { return '.' + e; }).join(',');
            }
            input.onchange = function () {
              var files = Array.from(input.files || []);
              if (!files.length) return resolve({ canceled: true, filePaths: [] });
              resolve({ canceled: false, filePaths: files.map(function (f) { return f.name; }), files: files });
            };
            input.click();
          } catch (e) { resolve({ canceled: true, filePaths: [] }); }
        });
      },
      showMessageBox: function (options) {
        var buttons = options && Array.isArray(options.buttons) ? options.buttons : [];
        var text = (options && options.message) || '';
        var response = 0;
        try {
          if (buttons.length > 1 && typeof window.confirm === 'function') response = window.confirm(text) ? 0 : Math.max(0, buttons.length - 1);
        } catch (e) {}
        return Promise.resolve({ response: response, checkboxChecked: false });
      },
      saveImage: function (dataUrl, name) { return Promise.resolve(downloadDataUrl(dataUrl, name)); }
    },
    clipboard: {
      readText: clipboardReadText,
      readImage: function () { return Promise.resolve(null); },
      writeText: clipboardWriteText,
      writeImage: function () { return Promise.resolve(true); },
      write: function (payload) { return clipboardWriteText(payload && payload.text); }
    },
    notification: {
      isSupported: function () { return Promise.resolve(typeof Notification !== 'undefined'); },
      requestRegistration: function () { return Promise.resolve(true); },
      sendNotification: function (payload) {
        try { if (typeof Notification !== 'undefined') new Notification((payload && payload.title) || 'WorkBuddy', { body: (payload && payload.body) || '' }); } catch (e) {}
        return Promise.resolve(true);
      }
    },
    globalShortcut: {
      updateToggleWindow: function () { return Promise.resolve(true); },
      onRegistrationStatus: function (handler) { return function () {}; }
    },
    localModels: {
      list: function () { return Promise.resolve([]); },
      startDownload: function () { return Promise.resolve(); },
      pauseDownload: function () { return Promise.resolve(); },
      toggleEnabled: function () { return Promise.resolve(); },
      onProgress: function (handler) { return function () {}; },
      getLlamaStatus: function () { return Promise.resolve({ ready: false, cpu: '', memoryGB: 0, variant: 'cpu', arch: 'x64' }); },
      startLlamaDownload: function () { return Promise.resolve(); },
      deleteLlamaServer: function () { return Promise.resolve(); },
      deleteModel: function () { return Promise.resolve(); },
      getDeploymentPlan: function () {
        return Promise.resolve({
          hardwareEligible: false,
          models: [],
          engine: {
            ready: false,
            needsUpdate: false,
            keepAlive: false,
            deployStatus: null,
            variant: 'cpu',
            variantDisplayName: 'CPU',
            arch: 'x64',
            currentVersion: null,
            launchArgsPreview: []
          }
        });
      },
      setEngineKeepAlive: function () { return Promise.resolve(); },
      onPlanUpdate: function (handler) { return function () {}; }
    },
    // 多窗口管理器：浏览器/服务端部署只有"一个窗口"，语义等价于单窗口自我引用。
    // 渲染层多处（Office 服务 bootstrap、独立窗口、artifact 新窗口）会调
    // windows.getSelf() / windows.list()，缺 list 会抛 "t.list is not a function"。
    windows: {
      getSelf: function () {
        return Promise.resolve({ appId: 'main', windowId: 'main-window', kind: 'main', title: 'WorkBuddy', focused: true });
      },
      list: function () {
        return Promise.resolve([{ appId: 'main', windowId: 'main-window', kind: 'main', title: 'WorkBuddy', focused: true }]);
      },
      getInitialPayload: function () { return Promise.resolve(null); },
      getSessionState: function () { return Promise.resolve(null); },
      setSessionState: function () { return Promise.resolve(true); },
      consumeMessages: function () { return Promise.resolve([]); },
      ackMessage: function () { return Promise.resolve(true); },
      open: function () { return Promise.resolve(null); },
      focus: function () { return Promise.resolve(false); },
      closeById: function () { return Promise.resolve(false); },
      close: function () { return Promise.resolve(); },
      navigate: function () { return Promise.resolve(); },
      postMessage: function () { return Promise.resolve(false); },
      reload: function () { try { window.location.reload(); } catch (e) {} return Promise.resolve(); },
      minimize: function () { return Promise.resolve(); },
      maximize: function () { return Promise.resolve(); },
      unmaximize: function () { return Promise.resolve(); },
      isMaximized: function () { return Promise.resolve(false); },
      isFullscreen: function () { return Promise.resolve(!!document.fullscreenElement); },
      setFullscreen: function (v) { return Promise.resolve(!!v); },
      toggleFullscreen: function () { return currentWindow.toggleFullscreen(); },
      onOpened: function () { return function () {}; },
      onClosed: function () { return function () {}; },
      onMessage: function () { return function () {}; },
      onStateChanged: function () { return function () {}; }
    },
    // 自建专家（experts）：桌面端本身在 preload 里就是 notSupported 兜底，
    // 这里给空集合，保证列表页显示为空而不是整页报错。
    experts: {
      custom: {
        list: function () { return Promise.resolve({ items: [], total: 0, hasMore: false }); },
        get: function () { return Promise.resolve(null); },
        delete: function () { return Promise.resolve(true); },
        addUser: function () { return Promise.resolve(null); },
        clearSessionMarker: function () { return Promise.resolve(true); }
      },
      cloudSync: {
        list: function () { return Promise.resolve({ items: [] }); },
        upload: function () { return Promise.resolve(null); },
        download: function () { return Promise.resolve(null); },
        deleteCloud: function () { return Promise.resolve(true); }
      },
      import: {
        preview: function () { return Promise.resolve(null); },
        fromPath: function () { return Promise.resolve(null); },
        fromUrl: function () { return Promise.resolve(null); }
      },
      share: {
        precheck: function () { return Promise.resolve({}); },
        exportZip: function () { return Promise.resolve(null); },
        scanStatus: function () { return Promise.resolve({}); }
      },
      requirements: function () { return Promise.resolve({}); }
    },
    performance: { getRendererMetrics: function () { return Promise.resolve({}); } },
    ipcRenderer: ipcRenderer
  };

  // -------------------------------------------------------------------------
  // Globals exposed by the preload
  // -------------------------------------------------------------------------
  window.workbuddyDesktop = desktopHost;
  window.vscode = { webUtils: { getPathForFile: function () { return ''; } } };
  window.__hostPlatform = Object.freeze({ platform: 'linux', arch: 'x64', hostArch: 'x64' });
  window.__hostPlatformProbe = Object.freeze({ resolvedBy: 'browser' });
  window.__WORKBUDDY_VERSION__ = APP_VERSION;
  window.__workbuddyStartupPerfD = { drain: function () { return []; } };
  window.__workbuddyDevtoolsTerminal = { attach: function () { return function () {}; } };
  window.__workbuddyResourceMonitor = { on: function () { return function () {}; } };

  window.__wbInvoke = function (channel, context) {
    var callArgs = Array.prototype.slice.call(arguments);
    return hostInvoke.apply(null, callArgs).catch(function (err) {
      throw err instanceof Error ? err : new Error(String(err));
    });
  };
  window.__wbOn = function (channel, listener) {
    return addHandler(wbEventHandlers, channel, listener);
  };
  window.__wbOff = function (channel, listener) {
    var set = wbEventHandlers.get(channel);
    if (set) set.delete(listener);
  };
  window.__wbEventBridge = function (callback) {
    wbEventBridgeCallbacks.add(callback);
    return function () { wbEventBridgeCallbacks.delete(callback); };
  };
  window.__wbBrowserPreviewSurfaceAck = function () {};
  window.__setShortcutRecordingState = function () {};
  window.__openStartupAnalysis = function () {};
  window.__getStartupTraceid = function () { return Promise.resolve(''); };
  window.__signalStartupFirstPaint = function () { return Promise.resolve(); };
  window.__signalFirstLocalListRendered = function () { return Promise.resolve(); };
  window.__signalConversationIntent = function () { return Promise.resolve(false); };
  window.__onRemoteWindowCloseRequest = function () { return function () {}; };
  window.__markRemoteWindowCloseReady = function () { return Promise.resolve(); };
  window.__confirmRemoteWindowClose = function () { return Promise.resolve(); };
  window.__cancelRemoteWindowClose = function () { return Promise.resolve(); };
  window.__getTdocImportPreloadUrl = function () { return Promise.resolve(''); };
  window.__getTdocPreviewPreloadUrl = function () { return Promise.resolve(''); };
  window.__getHostWebviewPreloadUrl = function () { return Promise.resolve(''); };
  window.__getLexiangWebviewPreloadUrl = function () { return Promise.resolve(''); };
  window.__getClientMenuPreloadUrl = function () { return Promise.resolve(''); };
  window.__setTencentDocsLanguage = function () { return Promise.resolve(); };
  window.__setTencentDocsTheme = function () { return Promise.resolve(); };

  // The renderer patches navigator.clipboard to the host bridge in Electron.
  try {
    if (navigator.clipboard) {
      navigator.clipboard.writeText = function (text) { return clipboardWriteText(text); };
    }
  } catch (e) {}

  // Connect the host event channel early so daemon events are not missed.
  ensureHostWs();

  // Hide the Electron-only window controls (minimize / maximize / close).
  // In fnOS the app lives in an iframe, so these buttons have no meaning.
  try {
    var wbStyle = document.createElement('style');
    wbStyle.id = 'wb-nas-style';
    wbStyle.textContent = '#workbuddy-window-controls-container{display:none!important}';
    (document.head || document.documentElement).appendChild(wbStyle);
  } catch (e) {}

  // -------------------------------------------------------------------------
  // 诊断面板（仅排查用）：抓 uncaught error / unhandledrejection / console.error
  // 显示在最上层，可一键复制堆栈，方便定位 "t.list is not a function" 一类
  // 只在运行时才出现的错。发布版可整体删掉这一段。
  // -------------------------------------------------------------------------
  (function installDiagnostics() {
    var recs = [];
    var panel = null;

    function normalize(err) {
      if (err && typeof err === 'object') {
        return { msg: String(err.message || err), stack: String(err.stack || '') };
      }
      return { msg: String(err), stack: '' };
    }

    function render() {
      try {
        if (!document.body) return;
        if (!panel) {
          panel = document.createElement('div');
          panel.id = 'wb-diag-panel';
          panel.style.cssText = 'position:fixed;left:12px;bottom:12px;width:720px;max-width:calc(100vw - 24px);'
            + 'max-height:46vh;overflow:auto;z-index:2147483600;background:rgba(16,18,24,.94);color:#e6e6e6;'
            + 'font:11px/1.5 ui-monospace,Consolas,monospace;border:1px solid #3a3f4b;border-radius:8px;'
            + 'box-shadow:0 8px 28px rgba(0,0,0,.45);padding:0;';
          document.body.appendChild(panel);
        }
        var html = '<div style="position:sticky;top:0;display:flex;gap:8px;align-items:center;'
          + 'padding:6px 8px;background:#1b1f27;border-bottom:1px solid #3a3f4b;">'
          + '<b style="flex:1">WB 诊断 · ' + recs.length + ' 条</b>'
          + '<button data-act="copy" style="cursor:pointer">复制全部</button>'
          + '<button data-act="diag" style="cursor:pointer">拉日志</button>'
          + '<button data-act="clear" style="cursor:pointer">清空</button>'
          + '<button data-act="hide" style="cursor:pointer">收起</button></div>';
        for (var i = recs.length - 1; i >= Math.max(0, recs.length - 6); i--) {
          var r = recs[i];
          html += '<div style="padding:6px 8px;border-bottom:1px dashed #2c313b;white-space:pre-wrap;word-break:break-all">'
            + '<span style="color:#ff8f8f">[' + r.src + ']</span> ' + escapeHtml(r.msg)
            + (r.stack ? '\n<span style="color:#8fb8ff">' + escapeHtml(r.stack.split('\n').slice(0, 8).join('\n')) + '</span>' : '')
            + '</div>';
        }
        panel.innerHTML = html;
        panel.querySelector('[data-act="copy"]').onclick = function () {
          var text = recs.map(function (r) {
            return '[' + r.src + '] ' + r.msg + (r.stack ? '\n' + r.stack : '');
          }).join('\n\n');
          try {
            if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text);
          } catch (e) {}
          var ta = document.createElement('textarea');
          ta.value = text; document.body.appendChild(ta); ta.select();
          try { document.execCommand('copy'); } catch (e) {}
          document.body.removeChild(ta);
          this.textContent = '已复制';
        };
        panel.querySelector('[data-act="diag"]').onclick = function () {
          var btn = this;
          btn.textContent = '拉取中…';
          var qs = (typeof TOKEN !== 'undefined' && TOKEN) ? ('?token=' + encodeURIComponent(TOKEN)) : '';
          fetch('/_wb/diag' + qs, { credentials: 'same-origin' })
            .then(function (r) { return r.json(); })
            .then(function (d) {
              var txt = (d.files || []).map(function (f) {
                return '== ' + f.file + ' (' + f.totalLines + ' 行)\n' + (f.picked || []).join('\n');
              }).join('\n\n');
              push('server-log', txt || ('空：' + JSON.stringify(d)));
              btn.textContent = '拉日志';
            })
            .catch(function (e) { push('diag-fail', e); btn.textContent = '拉日志'; });
        };
        panel.querySelector('[data-act="clear"]').onclick = function () { recs.length = 0; render(); };
        panel.querySelector('[data-act="hide"]').onclick = function () { panel.style.display = 'none'; };
      } catch (e) {}
    }

    function escapeHtml(s) {
      return String(s).replace(/[&<>]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]; });
    }

    function push(src, err) {
      try {
        var n = normalize(err);
        n.src = src;
        recs.push(n);
        if (recs.length > 40) recs.shift();
        if (panel) panel.style.display = 'block';
        render();
      } catch (e) {}
    }

    // 记录失败的 HTTP 请求（含响应体前 3KB）：400 这类"服务器判定参数不合法"
    // 只有看到响应体才知道真实原因。
    try {
      var origFetch = window.fetch;
      if (typeof origFetch === 'function') {
        window.fetch = function () {
          var args = arguments;
          var input = args[0];
          var u = typeof input === 'string' ? input : (input && input.url) || '';
          return origFetch.apply(window, args).then(function (res) {
            try {
              if (!res.ok) {
                res.clone().text().then(function (t) {
                  push('http ' + res.status + ' ' + String(u).slice(0, 200), t.slice(0, 3000) || '(空响应体)');
                }).catch(function () {});
              }
            } catch (e) {}
            return res;
          }, function (err) { push('fetch-fail ' + String(u).slice(0, 200), err); throw err; });
        };
      }
      var origOpen = XMLHttpRequest.prototype.open;
      var origSend = XMLHttpRequest.prototype.send;
      XMLHttpRequest.prototype.open = function (method, url) {
        this.__wbUrl = method + ' ' + url;
        return origOpen.apply(this, arguments);
      };
      XMLHttpRequest.prototype.send = function () {
        var xhr = this;
        xhr.addEventListener('loadend', function () {
          try {
            if (xhr.status >= 400) push('xhr ' + xhr.status + ' ' + String(xhr.__wbUrl || '').slice(0, 200), String(xhr.responseText || '').slice(0, 3000) || '(空响应体)');
          } catch (e) {}
        });
        return origSend.apply(this, arguments);
      };
    } catch (e) {}

    window.__wbListTrap = function (stack) { push('list-trap', stack); };
    window.addEventListener('error', function (ev) { push('error', ev && (ev.error || ev.message)); });
    window.addEventListener('unhandledrejection', function (ev) { push('reject', ev && ev.reason); });
    ['error', 'warn'].forEach(function (lvl) {
      var orig = console[lvl];
      console[lvl] = function () {
        try {
          var args = Array.prototype.slice.call(arguments);
          var errLike = null;
          for (var i = 0; i < args.length; i++) {
            if (args[i] instanceof Error) { errLike = args[i]; break; }
          }
          if (errLike) push('console.' + lvl, errLike);
          else if (lvl === 'error') {
            var txt = args.map(function (a) { return typeof a === 'string' ? a : ''; }).join(' ');
            if (/is not a function|Cannot read|undefined is not/.test(txt)) push('console.log', txt);
          }
        } catch (e) {}
        return orig.apply(console, arguments);
      };
    });
  })();

  // -------------------------------------------------------------------------
  // list 探针：在 Object.prototype 上挂一个非枚举的 list getter，只有当对象
  // 自己/原型链上都没有 list 时才会命中。命中时把当时的调用栈记下来，
  // 用来抓 "t.list is not a function" 到底是哪一行在调。最多记 40 条，
  // 记满自动移除，避免长期污染运行时。
  // -------------------------------------------------------------------------
  (function installListTrap() {
    var hits = 0;
    var LIMIT = 40;
    try {
      Object.defineProperty(Object.prototype, 'list', {
        configurable: true,
        enumerable: false,
        get: function () {
          try {
            hits += 1;
            var st = new Error('list-trap').stack || '';
            if (st.indexOf('assets/') >= 0 && window.__wbListTrap) window.__wbListTrap(st);
            if (hits >= LIMIT) {
              try { delete Object.prototype.list; } catch (e) {}
            }
          } catch (e) {}
          return undefined;
        },
        set: function (v) {
          try {
            Object.defineProperty(this, 'list', { value: v, writable: true, enumerable: true, configurable: true });
          } catch (e) {}
        }
      });
    } catch (e) {}
  })();

  console.info('[wb-shim] WorkBuddy NAS bridge installed');
})();

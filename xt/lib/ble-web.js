/*
 * ble-web.js — 浏览器 Web Bluetooth 传输层
 *
 * 提供和 lib/ble-node.js 完全同构的接口，好让 lib/ota.js 在手机浏览器里原样跑：
 *   discover()  → 走 navigator.bluetooth.requestDevice（必须由用户点击触发）
 *   connect(dev) → session
 *   session.request(cmd, sub, frame, keys, timeoutMs, preferOta) → payload
 *   session.write(frame, preferOta)
 *
 * 与官方 user.html 的差异（都是补齐，不是改变行为）：
 *   · 写失败 / already in progress 有串行队列 + 重试（安卓 writeWithoutResponse 偶发丢帧）
 *   · notif 订阅失败逐个降级，不整体抛错
 *   · gattserverdisconnected 统一走 onDisconnect 回调
 */
(function (root) {
  'use strict';
  var X = root.XTProto;

  var SVC_FILTER = [
    { namePrefix: 'XiaoteBox' },
    { namePrefix: 'xiaotebox' },
    { namePrefix: 'XTBox' },
    { namePrefix: 'XTBO' },
  ];

  function supported() {
    return !!(navigator && navigator.bluetooth && navigator.bluetooth.requestDevice);
  }

  /**
   * 弹出系统的蓝牙选择器，让用户挑设备。
   * 注意：必须在用户手势（click）的同步调用栈里调用，否则浏览器会拒绝。
   */
  function requestDevice(opts) {
    opts = opts || {};
    if (!supported()) {
      var e = new Error('当前浏览器不支持 Web Bluetooth。安卓请用 Chrome / Edge；iOS 请用 Bluefy 浏览器。');
      e.code = 'UNSUPPORTED';
      throw e;
    }
    var optSvcs = [X.UUID.DATA, X.UUID.OTA, X.UUID.NUS, X.UUID.VENDOR3].filter(Boolean);
    return navigator.bluetooth.requestDevice({
      filters: SVC_FILTER,
      optionalServices: optSvcs,
    }).catch(function (fe) {
      var msg = String((fe && fe.message) || fe);
      // 用户取消选择，不要退化成"列出全部设备"
      if (fe && (fe.name === 'NotFoundError' || /cancel/i.test(msg))) throw fe;
      if (/filter|unsupported|not implemented/i.test(msg)) {
        return navigator.bluetooth.requestDevice({ acceptAllDevices: true, optionalServices: optSvcs });
      }
      throw fe;
    });
  }

  function Session(device, chars, opts) {
    this.device = device;
    this.chars = chars;
    this.splitter = new X.FrameSplitter();
    this.waiters = [];
    this.closed = false;
    this.log = opts.log || function () {};
    this.onUnsolicited = opts.onUnsolicited || null;
    this.onDisconnect = opts.onDisconnect || null;
    this._writeChain = Promise.resolve();
    this._notifyTargets = [];
    var self = this;
    device.addEventListener('gattserverdisconnected', function () {
      self._failAll(new Error('连接已断开'));
      self.closed = true;
      if (self.onDisconnect) self.onDisconnect();
    });
  }

  Session.prototype._failAll = function (err) {
    var ws = this.waiters.splice(0);
    for (var i = 0; i < ws.length; i++) {
      clearTimeout(ws[i].timer);
      ws[i].reject(err);
    }
  };

  Session.prototype._pickWrite = function (preferOta) {
    var c = this.chars;
    if (preferOta) return c.otaWrite || c.dataWrite || c.nusRx;
    return c.dataWrite || c.nusRx || c.otaWrite;
  };

  Session.prototype._writeOnce = function (bytes, preferOta) {
    var ch = this._pickWrite(preferOta);
    if (!ch) return Promise.reject(new Error('写特征缺失（DATA_WRITE / NUS_RX / OTA_WRITE 都没有）'));
    var u8 = new Uint8Array(bytes);
    var pr = ch.properties || {};
    var p;
    try {
      if (pr.write && ch.writeValueWithResponse) p = ch.writeValueWithResponse(u8);
      else if (pr.writeWithoutResponse && ch.writeValueWithoutResponse) p = ch.writeValueWithoutResponse(u8);
      else if (ch.writeValueWithResponse) p = ch.writeValueWithResponse(u8);
      else if (ch.writeValueWithoutResponse) p = ch.writeValueWithoutResponse(u8);
      else p = ch.writeValue(u8);
    } catch (e) {
      return Promise.reject(e);
    }
    return Promise.resolve(p);
  };

  /** 串行化写入：Web Bluetooth 对同一特征并发写会抛 "GATT operation already in progress" */
  Session.prototype.write = function (frame, preferOta) {
    var self = this;
    this.log('tx', X.hex(frame));
    var task = this._writeChain.then(function () {
      if (self.closed) throw new Error('连接已断开');
      return self._writeOnce(frame, preferOta).catch(function (e) {
        var msg = String((e && e.message) || e);
        if (/already in progress|GATT operation/i.test(msg)) {
          return new Promise(function (r) { setTimeout(r, 120); })
            .then(function () { return self._writeOnce(frame, preferOta); });
        }
        throw e;
      });
    });
    // 链不因单次失败而断掉
    this._writeChain = task.catch(function () {});
    return task;
  };

  Session.prototype.awaitFrame = function (keys, timeoutMs) {
    var self = this;
    return new Promise(function (resolve, reject) {
      var w = { keys: keys, resolve: resolve, reject: reject, timer: null };
      w.timer = setTimeout(function () {
        var i = self.waiters.indexOf(w);
        if (i >= 0) self.waiters.splice(i, 1);
        reject(new Error('等待盒子应答超时（' + keys.join('/') + '）'));
      }, timeoutMs || 3000);
      self.waiters.push(w);
    });
  };

  Session.prototype.request = function (cmd, sub, frame, keys, timeoutMs, preferOta) {
    var self = this;
    var p = this.awaitFrame(keys, timeoutMs);
    return this.write(frame, preferOta).then(function () { return p; });
  };

  Session.prototype._dispatch = function (frameBytes) {
    var fr = X.parseFrame(frameBytes);
    if (!fr) return;
    var bits = X.hex(frameBytes) + (fr.chkOk ? '' : '  [!! checksum]');
    this.log('rx', bits);
    var key = fr.cmd + '-' + fr.sub;
    for (var i = this.waiters.length - 1; i >= 0; i--) {
      var w = this.waiters[i];
      if (w.keys.indexOf(key) >= 0) {
        this.waiters.splice(i, 1);
        clearTimeout(w.timer);
        w.resolve(fr.payload);
        return;
      }
    }
    if (this.onUnsolicited) this.onUnsolicited(fr);
  };

  Session.prototype.disconnect = function () {
    this.closed = true;
    this._failAll(new Error('主动断开'));
    try {
      var s = this.device && this.device.gatt && this.device.gatt.connected;
      if (s) this.device.gatt.disconnect();
    } catch (e) {}
  };

  /**
   * 连上设备并订阅所有 notify 特征。
   * @param device  navigator.bluetooth.requestDevice 返回的对象
   */
  function connect(device, opts) {
    opts = opts || {};
    return Promise.resolve()
      .then(function () {
        if (!device.gatt) throw new Error('设备不支持 GATT');
        return device.gatt.connect();
      })
      .then(function (server) { return server.getPrimaryServices(); })
      .then(function (svcs) {
        var byUuid = {};
        var seq = Promise.resolve();
        for (var i = 0; i < svcs.length; i++) {
          (function (svc) {
            seq = seq.then(function () {
              return svc.getCharacteristics().then(function (chs) {
                for (var j = 0; j < chs.length; j++) byUuid[chs[j].uuid.toLowerCase()] = chs[j];
              });
            });
          })(svcs[i]);
        }
        return seq.then(function () { return byUuid; });
      })
      .then(function (byUuid) {
        var chars = {
          dataWrite: byUuid[X.UUID.DATA_WRITE.toLowerCase()] || null,
          nusRx: byUuid[X.UUID.NUS_RX.toLowerCase()] || null,
          otaWrite: byUuid[X.UUID.OTA_WRITE.toLowerCase()] || null,
          notify: [],
        };
        // 优先订阅这三个；再兜底任何带 notify/indicate 的
        var pref = [X.UUID.DATA_NOTIFY, X.UUID.OTA_NOTIFY, X.UUID.NUS_TX];
        for (var k = 0; k < pref.length; k++) {
          var c = byUuid[pref[k].toLowerCase()];
          if (c && chars.notify.indexOf(c) < 0) chars.notify.push(c);
        }
        for (var u in byUuid) {
          var cc = byUuid[u];
          if (chars.notify.indexOf(cc) >= 0) continue;
          var pr = cc.properties || {};
          if (pr.notify || pr.indicate) chars.notify.push(cc);
        }
        if (!chars.dataWrite && !chars.nusRx && !chars.otaWrite) {
          throw new Error('没找到任何可写特征，这台设备不像 XT盒子（UUID 不匹配）');
        }

        var sess = new Session(device, chars, opts);
        var sub = Promise.resolve();
        chars.notify.forEach(function (tgt) {
          sub = sub.then(function () {
            return tgt.startNotifications().then(function (d) {
              (d || tgt).addEventListener('characteristicvaluechanged', function (ev) {
                var dv = ev.target.value;
                var arr = [];
                for (var k2 = 0; k2 < dv.byteLength; k2++) arr.push(dv.getUint8(k2));
                var frames = sess.splitter.push(arr);
                for (var f = 0; f < frames.length; f++) sess._dispatch(frames[f]);
              });
            }).catch(function () { /* 单个订阅失败不影响其它 */ });
          });
        });
        return sub.then(function () {
          return new Promise(function (r) { setTimeout(r, 200); });
        }).then(function () { return sess; });
      });
  }

  root.XTBle = {
    supported: supported,
    requestDevice: requestDevice,
    connect: connect,
    Session: Session,
    SVC_FILTER: SVC_FILTER,
  };
}(typeof self !== 'undefined' ? self : this));
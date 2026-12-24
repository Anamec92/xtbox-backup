/*
 * app.js — XT盒子 网页刷写台（手机浏览器 Web Bluetooth）
 *
 * 流程：
 *   1. 点「选择盒子」→ 系统蓝牙选择器 → 连上
 *   2. 读版本 / 读开关（可选，用来确认设备活着）
 *   3. 选固件 → 自动预检（大小 / CRC / 向量表 / 盲区）→ 点刷写
 *
 * 这里没有任何账号、链接、sessionToken 的概念：全程只跟盒子本体通信。
 */
(function () {
  'use strict';
  var X = window.XTProto, OTA = window.XTOta, BLE = window.XTBle;

  // 授权/激活配置：本部署是纯静态站、没有服务端，默认不自动激活。
  // 若要接通新版固件的「在线授权」链路，填上 niumark 的激活接口与凭据（k + sessionToken）。
  // 留空时：authCap 为真但未授权 → 开关只读，页面提示需要激活服务。
  var ACTIVATION = {
    activateUrl: '',   // e.g. 'https://niumark.cn/xtbox-auth/activate'
    creds: null,       // e.g. { k:'…', sessionToken:'…', hwHash:'…', hwHashLegacy:'…', hwTraits:{}, hwHashLegacy:'' }
  };

  var S = {
    device: null, sess: null, connected: false,
    manifest: null, fwBytes: null, fwItem: null, fwName: '',
    lastFlags: null, lastSwRes: null,
    devLog: null, devLogWarned: false,
    busy: false, otaRunning: false,
    logs: [],
    // 新版固件授权态：authCap=盒子支持授权握手；licensed=已激活
    auth: { authCap: false, licensed: false, supported: false, busy: false, error: '', errorCode: '', uidHex: '' },
  };

  var $ = function (id) { return document.getElementById(id); };

  function ts() {
    var d = new Date();
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0') + ':' + String(d.getSeconds()).padStart(2, '0');
  }

  function log(msg, cls) {
    S.logs.push({ t: ts(), m: msg, c: cls || '' });
    // ★ 上限必须大于「一次完整刷写的日志条数」。
    //   215 包 × (1 条 tx + 1 条 rx) ≈ 430 行，原来 400 会把前 20 多包挤掉，
    //   导致事后拿到的日志从包 #22 开始，误判成「续刷」。改成 3000 可容下 1400 包。
    if (S.logs.length > 3000) S.logs.shift();
    var box = $('logBox');
    if (!box) return;
    var line = document.createElement('div');
    line.className = 'logline ' + (cls || '');
    line.innerHTML = '<span class="lt">' + ts() + '</span>' + escapeHtml(msg);
    box.appendChild(line);
    box.scrollTop = box.scrollHeight;
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
  }

  function setBadge(id, text, kind) {
    var el = $(id);
    if (!el) return;
    el.textContent = text;
    el.className = 'badge ' + (kind || '');
  }

  // ── 连接 ─────────────────────────────────────────────────────────────
  function onPickDevice() {
    if (!BLE.supported()) {
      $('bleHint').innerHTML = '这台浏览器不支持 Web Bluetooth。<br>' +
        '安卓请用 <b>Chrome</b> 或 <b>Edge</b>。<br>' +
        'iOS 只有第三方浏览器实现了 Web Bluetooth：' +
        '<a href="https://apps.apple.com/cn/search?term=Bluefy" target="_blank" rel="noopener" ' +
        'style="color:#4d9dff;text-decoration:underline"><b>点此安装 Bluefy</b></a>' +
        '，再用 Bluefy 打开本页。';
      $('bleHint').className = 'hint warn';
      return;
    }
    // 必须在用户手势里同步发起
    var pr = BLE.requestDevice();
    setBadge('bleBadge', '选择中…', 'busy');
    pr.then(function (dev) {
      S.device = dev;
      log('已选择设备：' + (dev.name || '(无名)') + '  id=' + (dev.id || '?'));
      return doConnect();
    }).catch(function (e) {
      // ★ 诊断：e 可能不是 Error（Chrome 某些 WebBLE 失败会抛裸数字/DOMException），
      //   把 name / message / code / 类型全都打出来，否则只看到「连接失败：2」无从判断。
      var msg = String((e && e.message) || e);
      var detail = [
        'name=' + (e && e.name || '?'),
        'message=' + (e && e.message !== undefined ? String(e.message) : '(无)'),
        'code=' + (e && e.code !== undefined ? String(e.code) : '(无)'),
        'type=' + (typeof e),
        'str=' + String(e),
      ].join(' ');
      if (e && (e.name === 'NotFoundError' || /cancel/i.test(msg))) {
        setBadge('bleBadge', '未连接', '');
        log('已取消选择', 'warn');
      } else {
        setBadge('bleBadge', '连接失败', 'err');
        log('连接失败：' + msg, 'err');
        log('  详细：' + detail, 'err');
      }
    });
  }

  // ★ 统一的「连接已建立」收尾。
  //   三处重连路径（手动连接 / 刷写中掉线自动重连 / 刷完自动重连）都必须走这里。
  //   2026-12-11 现场故障：刷完固件后前端自动重连成功，蓝牙徽标显示「已连接」，
  //   但「设备调试日志」空白、「诊断实时回传」永远停在「等待中」——
  //   原因是 finishFlash 的重连回调只设了 S.sess/S.connected，**没有调用 startDiagPoll()**，
  //   也没有重挂 sess.onUnsolicited，于是 2 秒轮询定时器根本没起来，
  //   状态页一次都没读、A3/D1 帧也一帧都收不到。与固件无关。
  function attachSession(sess) {
    S.sess = sess;
    S.connected = true;
    sess.onUnsolicited = function (fr) { onDevFrame(fr); };   // D1 调试帧入口
    renderDiagBadge();
    startDiagPoll();                                          // 起 2 秒轮询 + 上报
    renderButtons();
    return refreshAll();
  }

  function doConnect() {
    if (!S.device) return Promise.reject(new Error('先选择设备'));
    return BLE.connect(S.device, {
      log: function (dir, hex) {
        if (dir === 'tx') log('→ ' + hex, 'tx');
        else log('← ' + hex, 'rx');
      },
      onDisconnect: function () {        S.connected = false; S.sess = null;
        S.auth = { authCap: false, licensed: false, supported: false, busy: false, error: '', errorCode: '', uidHex: '' };
        setBadge('bleBadge', '已断开', 'warn');
        log('设备断开连接', 'warn');
        renderSwitches(null, {});
        renderButtons();
        if (S.otaRunning) {
          // ⚠ 刷写中途掉线：旧 session 已 closed，本次刷写必然失败，重连救不回来。
          // 这里只做「重连好让用户能立刻点重新开始」，并明确告诉用户必须从头重刷。
          log('刷写过程中蓝牙断开 —— 本次刷写已失败，设备停在 bootloader。', 'err');
          log('等 3 秒尝试重连；重连后请把「包间延时」调到 20–30ms，然后从头重刷。', 'warn');
          S.otaRunning = false;
          setTimeout(function () {
            BLE.connect(S.device, {}).then(function (s) {
              attachSession(s);
              setBadge('bleBadge', '已重连', 'ok');
              log('重连成功 —— 现在点「开始刷写」从头重刷。', 'ok');
            }).catch(function (e) { log('重连失败：' + e.message + '（手动点「连接设备」重试）', 'err'); });
          }, 3000);
        }
      },
    }).then(function (sess) {
      setBadge('bleBadge', '已连接', 'ok');
      log('已连接：' + (S.device.name || 'XT盒子'), 'ok');
      return attachSession(sess);      // ★ 统一收尾：挂 D1 入口 + 起轮询 + 刷状态
    });
  }

  // ── 设备调试日志（固件里挂的 D1 帧）────────────────────────────────
  // 老格式（载荷 8B）：
  //   55 AA A3 00 00 08 D1 <flags> <cntHi> <cntLo> <mux> <lvl> 00 00 <chk>
  // 抓帧格式（载荷 16B，固件带 sniff370 时）：
  //   55 AA A3 00 00 10 D1 <flags> <cntHi> <cntLo> <mux> <lvl>
  //      <sCnt0..3>  0x370 收帧计数（LE u32）
  //      <sB0> <sCnt4> <sB3> <sB4>
  //   flags  固件此刻真实看到的 ctx[0x74]
  //   cnt    0x3FD 钩子被命中的次数（16 位）
  //   mux    最后一次命中的帧 payload[0]&7
  //   lvl    最后一次命中的 payload[5]&7（EAP 要它变成 4）
  function onDevFrame(fr) {
    if (fr.cmd !== 0xA3 || !fr.payload || fr.payload.length < 8) return;
    if (fr.payload[0] !== 0xD1) return;
    var flags = fr.payload[1];
    var cnt = (fr.payload[2] << 8) | fr.payload[3];
    var mux = fr.payload[4], lvl = fr.payload[5];
    var d = { flags: flags, cnt: cnt, mux: mux, lvl: lvl, at: Date.now() };

    // DMS 专用日志字段（dms_logfield 固件）：载荷 8B，payload[6]/[7] 不再是 00 00
    //   payload[6] = 0x3FD 钩子命中次数 HIT（hook 每次进入 +1）
    //   payload[7] = 实际清 bit43 次数 CLR（四道门控全过才 +1）
    // 只对「非抓帧」（载荷 < 14）启用；抓帧版 [6..9] 被 0x370 计数占用。
    if (fr.payload.length >= 8 && fr.payload.length < 14) {
      d.dmsHit = fr.payload[6];
      d.dmsClr = fr.payload[7];
      d.hasDms = true;
    }

    // 载荷 >= 14 字节 = 固件带 0x370 抓帧
    // 索引基准：parseFrame 返回的 payload 已去掉 6 字节头，
    // 所以「帧内偏移 +N」对应「payload[N-6]」。
    //   帧 +0xc..+0xf = sCnt(LE u32) → payload[6..9]
    //   帧 +0x10 = sB0 → payload[10]
    //   帧 +0x11 = sCounter → payload[11]
    //   帧 +0x12 = sB3 → payload[12]
    //   帧 +0x13 = sB4 → payload[13]
    if (fr.payload.length >= 14) {
      d.sCnt = fr.payload[6] | (fr.payload[7] << 8) |
               (fr.payload[8] << 16) | (fr.payload[9] << 24);
      d.sB0 = fr.payload[10];
      d.sCounter = fr.payload[11] & 0x0F;
      d.sB3 = fr.payload[12];
      d.sB4 = fr.payload[13];
      d.hasSniff = true;
    }
    S.devLog = d;
    renderDevLog();
    if (cnt === 0 && !S.devLogWarned) {
      S.devLogWarned = true;
      log('设备日志：0x3FD 钩子命中 0 次 —— 固件补丁没被执行，' +
          'flags 改得再对也不会有效果', 'err');
    }
  }

  function renderDevLog() {
    var box = $('devLog');
    if (!box) return;
    var d = S.devLog;
    if (!d) {
      box.textContent = '还没收到设备日志（刷完实验版固件并连上盒子后会出现）';
      setBadge('devLogBadge', '—', '');
      return;
    }
    // ★ all5：第 5 页承载的 DMS 计数（8 位，会回绕；看「是否在涨」而不是字面值）
    if (d.src === 'pg5') {
      box.textContent = [
        '── DMS 摄像头抑制（第5页承载，不依赖 D1 帧）──',
        '0x3FD 钩子命中 : ' + d.dmsHit + ' 次' + (d.dmsHit === 0 ? '  ✗ 没收到 0x3FD' : '  ✓ 在收'),
        '实际清 bit43   : ' + d.dmsClr + ' 次' + (d.dmsClr === 0 ? '  ✗ 门控未过' : '  ✓ 在抑制 DMS'),
        '',
        '注：两个都是 8 位计数，0..255 回绕；判断标准是「开着 AP 时 CLR 是否在涨」。',
      ].join('\n');
      setBadge('devLogBadge',
        d.dmsClr > 0 ? 'DMS 抑制中' : (d.dmsHit > 0 ? '门控未过' : '钩子未命中'),
        d.dmsClr > 0 ? 'ok' : 'err');
      return;
    }
    var hex2 = function (v) {
      return ('0' + (v & 0xFF).toString(16).toUpperCase()).slice(-2);
    };
    var lines = [];
    lines.push('固件读到的 flags : 0x' + d.flags.toString(16).toUpperCase().padStart(2, '0') +
      '  ' + bitsLine(d.flags));
    lines.push('0x3FD 钩子命中   : ' + d.cnt + ' 次' +
      (d.cnt === 0 ? '   ✗ 补丁未生效' : '   ✓ 补丁在跑'));
    lines.push('最后命中 mux     : ' + d.mux + (d.mux === 1 ? '  ✓ 是我们要改的 mux1' : '  （不是 mux1，改不了）'));
    lines.push('最后命中层级 b40-42: ' + d.lvl + (d.lvl === 7 ? '  ✓ 已置为 EAP(7)' : '  ✗ 仍是 ' + d.lvl));
    if (d.hasDms) {
      lines.push('');
      lines.push('── DMS 摄像头抑制 ────────────────');
      lines.push('0x3FD 钩子命中   : ' + d.dmsHit + ' 次' +
        (d.dmsHit === 0 ? '  ✗ 没收到 0x3FD' : '  ✓ 在收'));
      lines.push('实际清 bit43     : ' + d.dmsClr + ' 次' +
        (d.dmsClr === 0 ? '  ✗ 门控未全过（DND/AP/新鲜度/state）' : '  ✓ 在抑制 DMS'));
      if (d.dmsHit > 0 && d.dmsClr === 0) {
        lines.push('  排查：DND 帧是否在发且 <1000ms；AP 是否激活；state 是否 3..6');
      }
    }
    if (d.hasSniff) {
      lines.push('');
      lines.push('── 0x370 抓帧 ──────────────────────');
      lines.push('收帧计数         : ' + d.sCnt + ' 次' +
        (d.sCnt === 0 ? '   ✗ 车上没有 0x370（或不在 CAN1=13/14 = Chassis CAN）' : '   ✓ 在收'));
      if (d.sCnt > 0) {
        lines.push('最后 payload[0]  : 0x' + hex2(d.sB0) + '');
        lines.push('最后 counter     : ' + d.sCounter + '（低 4 位）');
        lines.push('最后 payload[3]  : 0x' + hex2(d.sB3));
        lines.push('最后 payload[4]  : 0x' + hex2(d.sB4) + '  (handsOnLevel 在 bit7:6)');
      }
    }
    box.textContent = lines.join('\n');
    if (d.hasDms) {
      setBadge('devLogBadge',
        d.dmsClr > 0 ? 'DMS 抑制中' : (d.dmsHit > 0 ? '门控未过' : '钩子未命中'),
        d.dmsClr > 0 ? 'ok' : 'err');
    } else {
      setBadge('devLogBadge', d.cnt === 0 ? '钩子未命中' : '钩子在跑',
        d.cnt === 0 ? 'err' : 'ok');
    }
  }

  function bitsLine(v) {
    // bit3 是反向位：清 0 才表示绿灯续行"开"，所以这里要单独标注
    var names = ['AP_293', 'TLSSC_3FD', 'DND', null, '绿灯闸门', 'EAP(0x331)', '召唤', '0x370 力矩'];
    var on = [];
    for (var i = 0; i < 8; i++) {
      if (i === 3) { on.push('绿灯续行' + ((v & 0x08) ? '关' : '开')); continue; }
      if (v & (1 << i)) on.push(names[i]);
    }
    return '[' + on.join(', ') + ']';
  }

  // ── BLE 诊断实时回传 ─────────────────────────────────────────────────
  // 为什么要做：0x370 的计数全是 u8（模 256），单次快照的字面值随刷新时刻变化，
  // 靠人截图比对必然误判（diag3 那次 ckok 字面 7、真值 263 就是典型）。
  // 改成每 2 秒自动读一次状态页并 POST 到 /diag/report，服务器按天落 JSONL，
  // 分析时直接看时间线 / grep，不用再让人在车边截图。
  //
  // 端点是全站唯一对外可写的入口，服务端收紧见 admin/diag.js 顶部注释。
  var DIAG = {
    url: '/diag/report',
    intervalMs: 2000,
    storeKey: 'xtdiag_push',
  };
  var diagState = {
    timer: null, inflight: false,
    sent: 0, failed: 0, lastErr: '', lastOkAt: 0, lastAt: 0,
    lastReadAt: 0, lastReadOk: false, lastReadErr: '', lastKind: '',
  };

  function diagEnabled() {
    try {
      var v = localStorage.getItem(DIAG.storeKey);
      return v === null ? true : v === '1';
    } catch (e) { return true; }
  }

  function setDiagEnabled(on) {
    try { localStorage.setItem(DIAG.storeKey, on ? '1' : '0'); } catch (e) { /* 隐私模式下写不进去，按开处理 */ }
    if (on) startDiagPoll(); else stopDiagPoll();
    renderDiagBadge();
  }

  function diagDeviceName() {
    var d = S.device;
    if (!d) return '';
    var s = (d.name || '') + (d.id ? '#' + String(d.id).slice(0, 8) : '');
    return s.slice(0, 64);
  }

  function pushDiagSnapshot(e, text) {
    if (!e) return;
    if (!diagEnabled()) return;
    if (diagState.inflight) return;          // 弱网下别把请求堆起来
    diagState.lastAt = Date.now();

    var hex = function (v) { return ('0' + ((v | 0) & 0xFF).toString(16).toUpperCase()).slice(-2); };
    var rec = {
      v: 1,
      ts: Date.now(),
      kind: e.kind || '',
      fw: (S.fwItem && S.fwItem.id) || '',
      ver: ($('verText') && $('verText').textContent) || '',
      dev: diagDeviceName(),
      ua: navigator.userAgent || '',
      src: 'web',
      pg5: (e.raw || []).map(hex).join(''),
      f: {},
      text: text || '',
    };
    // 数值字段：只挑服务端白名单里有的，类型必须是 number
    // ★ txfail 是 tsldiag9 的核心新字段（TX 核心返回 4 = 三 mailbox 全忙 = 帧没上总线）。
    //   2026-12-07 07:34 实测复盘时发现它一直没上报 —— 白名单漏了它，
    //   导致「帧进了 mailbox 但没被本机收回」和「帧根本没进 mailbox」两种故障
    //   只能靠 pg5 原始字节手工反解。补进白名单。
    // ★ tsldiag10 新增 CAN 寄存器字段（lec/tec/terr/ewgf/epvf/boff/inak/slak）。
    //   教训：diag9 的 txfail 曾因两端白名单都漏了而静默消失，
    //   这次在同一个位置一次性补全，避免再犯。
    ['rx370', 'tx370', 'txfail', 'terr', 'ckOk', 'ckBad', 'win', 'gated', 'bit7', 'apB4', 'apB8',
     'lec', 'tec', 'ewgf', 'epvf', 'boff', 'inak', 'slak',
     'rxCan1', 'rxCan2', 'oriP4', 'oriP6', 'oriP2', 'hol', 'counter', 'dlc',
     'cnt', 'sCnt', 'mux', 'lvl', 'sum309', 'sum3db', 'sumTx'].forEach(function (k) {
      if (typeof e[k] === 'number' && isFinite(e[k])) rec.f[k] = e[k];
    });
    // ★ tsldiag11 第 6 页：CAN1/CAN2 双控制器状态（字段展平，服务端只收 u8）。
    //   命名 c1*/c2* 避免与第 5 页活动路的 lec/tec 混淆：
    //     c1Esr/c1Tec/c1Msr/c1Btr  对应 CAN_ESR.low / ESR[15:8] / CAN_MSR.low / CAN_BTR.low
    [['c1', e.can1], ['c2', e.can2]].forEach(function (pair) {
      var pre = pair[0], c = pair[1];
      if (!c || typeof c !== 'object') return;
      ['esr', 'tec', 'msr', 'btr', 'lec', 'brp', 'prescaler'].forEach(function (k) {
        if (typeof c[k] === 'number' && isFinite(c[k])) rec.f[pre + k] = c[k];
      });
      ['ewgf', 'epvf', 'boff', 'inak', 'slak'].forEach(function (k) {
        if (typeof c[k] === 'boolean') rec.f[pre + k.charAt(0).toUpperCase() + k.slice(1)] = c[k] ? 1 : 0;
      });
    });
    if (e.bitrate && typeof e.bitrate === 'object') {
      rec.f.kbps = e.bitrate.kbpsAt36MHz || 0;
      rec.f.sameBrp = e.bitrate.sameBrp ? 1 : 0;
      rec.f.btrStaticH = (e.bitrate.btrStatic >>> 16) & 0xFF;
      rec.f.btrStaticL = e.bitrate.btrStatic & 0xFF;
    }
    // ★ diag12：注入帧快照（无 CAN 分析仪时唯一的「发出去那帧」观测口）
    if (e.snapshot && typeof e.snapshot === 'object') {
      rec.f.injHo = e.snapshot.ho;
      rec.f.injCtr = e.snapshot.ctr;
      rec.f.injCk = e.snapshot.ck;
      rec.f.snapshot = e.snapshot.ho1 ? 1 : 0;
    }
    if (e.raw6) rec.pg6 = e.raw6.map(hex).join('');
    // ★ 22:30 状态页缺页诊断：让后台能区分「页0少报 / 补读失败 / magic 不识别」。
    if (e.pageInfo && typeof e.pageInfo === 'object') {
      if (typeof e.pageInfo.declared === 'number') rec.f.pgDec = e.pageInfo.declared;
      if (typeof e.pageInfo.got === 'number') rec.f.pgGot = e.pageInfo.got;
      var mg = e.pageInfo.magics || [];
      if (typeof mg[4] === 'number') rec.f.pg5Magic = mg[4];
    }
    if (typeof e.imgLen === 'number') rec.f.imgLen = e.imgLen;
    // ★ 回绕反解一起报上去：字面值会骗人（ckok 字面 7 / 真值 263），
    //   服务端时间线直接用真值做变化点检测，省得分析时再算一遍。
    if (typeof e.win === 'number' && typeof e.tx370 === 'number') {
      rec.f.ckTrue = e.win + e.tx370;
      rec.f.rxTrue = (e.gated | 0) + rec.f.ckTrue + (e.ckBad | 0);
    }
    // ★ 注入期判定用的两个派生量：服务端不必再从时间序列里反推。
    //   txTry   = 真正调用过 TX 的次数（成功 + 失败）
    //   winRate = 自帧回环率，win/tx。注入值全在窗口外，所以「帧真上了总线」
    //             必然表现为 win ≈ tx；win ≈ 0 就是帧没回来。
    if (typeof e.tx370 === 'number' && typeof e.txfail === 'number') {
      rec.f.txTry = e.tx370 + e.txfail;
    }
    // ★ dms_logfield：把 D1 帧的 DMS 计数并进 diag 上报包。
    //   HIT = 0x3FD 钩子命中次数，CLR = 实际清 bit43 次数（四道门控全过）。
    //   这两个值来自 onDevFrame 解析的 D1 帧，存在 S.devLog；D1 帧本身只在
    //   「设备调试日志」面板本地显示、不回传后台，所以必须在这里显式搭车。
    //   dmsAge = 距最后一帧 D1 的秒数（0..255），用来过滤陈旧快照：
    //   断开连接 / 停止上报后 S.devLog 会保留旧值，Age 大了就别当成实时数据。
    if (S.devLog && S.devLog.hasDms) {
      rec.f.dmsHit = S.devLog.dmsHit;
      rec.f.dmsClr = S.devLog.dmsClr;
      rec.f.dmsAge = Math.min(255, Math.max(0,
        Math.round((Date.now() - (S.devLog.at || 0)) / 1000)));
    }

    diagState.inflight = true;
    // ★ 22:25：加 8 秒硬超时。弱网下一次 fetch 卡住会让 inflight 永远为 true，
    //   后面所有快照都被 `if (diagState.inflight) return` 丢掉，表现成「永远等待中」。
    var ac = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    var to = ac ? setTimeout(function () { ac.abort(); }, 8000) : 0;
    (function () {
      // 本地备份版：没有服务端，诊断快照只留在本机 localStorage（最多 300 条）
      try {
        var k = 'xtdiag_local';
        var arr = JSON.parse(localStorage.getItem(k) || '[]');
        arr.push({ t: Date.now(), rec: rec });
        if (arr.length > 300) arr = arr.slice(arr.length - 300);
        localStorage.setItem(k, JSON.stringify(arr));
      } catch (e) {}
      return Promise.resolve({ text: function () { return Promise.resolve('{"ok":true}'); }, status: 200 });
    })()
    .then(function (r) {
      return r.text().then(function (t) {
        var j = null;
        try { j = JSON.parse(t); } catch (err) { /* 非 JSON 回包按状态码判 */ }
        return { code: r.status, j: j };
      });
    }).then(function (o) {
      if (o.code === 200 && o.j && o.j.ok) {
        diagState.sent++;
        diagState.lastOkAt = Date.now();
        diagState.lastErr = '';
      } else {
        diagState.failed++;
        diagState.lastErr = 'HTTP ' + o.code + ' ' + ((o.j && o.j.error) || '').slice(0, 60);
      }
    }).catch(function (err) {
      diagState.failed++;
      diagState.lastErr = String((err && err.message) || err).slice(0, 60);
    }).then(function () {
      if (to) clearTimeout(to);
      diagState.inflight = false;
      renderDiagBadge();
    });
  }

  // 轻量轮询：只读开关（状态页里带第 5 页），不碰版本读取、不触发激活握手。
  // 刷写中 / 页面在后台时一律停手 —— BLE 带宽很窄，不能跟 OTA 抢。
  function refreshDiagOnly() {
    if (!S.sess || !S.connected) return Promise.resolve();
    if (S.otaRunning || S.busy) return Promise.resolve();
    if (document.hidden) return Promise.resolve();
    return OTA.readSwitches(S.sess, function () {}, S.fwItem && S.fwItem.id || '')
      .then(function (r) {
        diagState.lastReadAt = Date.now();
        diagState.lastReadOk = !!(r && r.ok);
        diagState.lastReadErr = (r && r.reasons) ? JSON.stringify(r.reasons).slice(0, 120) : '';
        if (r && r.ok) {
          var epas = r.status && r.status.epas;
          diagState.lastKind = (epas && epas.kind) || '(无 epas)';
          if (epas) {
            renderEpas(epas);   // renderEpas 内部已 pushDiagSnapshot，别重复上报
          } else {
            // ★ 22:30：epas 为空几乎都是「镜像不足第5页」。把页数现场随上报带出去，
            //   并让「设备调试日志」面板显示可读原因，而不是永远停在「还没收到」。
            var st = r.status || {};
            var pi = st.pageInfo || {};
            var why = '状态页读到 ' + (pi.got || '?') + '/' + (pi.declared || '?') +
              ' 页（镜像 ' + (st.imgLen || 0) + 'B），未含第5/6页 → 无 DMS/召唤字段';
            var extraTxt = (pi.extra || []).map(function (x) {
              return '页' + x.page + ':' + x.err + '(len=' + x.len + ',hex=' + x.hex + ')';
            }).join('；');
            var whyFull = why + (extraTxt ? '；补读失败[' + extraTxt + ']' : '');
            pushDiagSnapshotSafe('noEpas', st, whyFull);
            showDevLogDiag('诊断：' + whyFull + '。已读各页 magic（页序0..N-1）=[' +
              (pi.magics || []).map(function (m) { return ('0' + m.toString(16)).slice(-2); }).join(' ') +
              ']。整份状态页只有 ' + (pi.got || 0) + ' 页，没有第5页。' +
              '盒内固件仍是 4 页老版本，请重刷 all6_eap12 并确认刷写成功。');
          }
        } else {
          // ★ 读取失败也要上报，否则后台完全看不到现场，页面永远停在「等待中」。
          diagState.lastKind = 'readFail';
          pushDiagSnapshotSafe('readFail', null,
            '状态页读取失败：' + diagState.lastReadErr);
          showDevLogDiag('诊断：状态页读取失败 —— ' + diagState.lastReadErr);
          renderDiagBadge();
        }
      })
      .catch(function (e) {
        diagState.lastReadAt = Date.now();
        diagState.lastReadOk = false;
        diagState.lastReadErr = String((e && e.message) || e).slice(0, 120);
        diagState.lastKind = 'readFail';
        pushDiagSnapshotSafe('readFail', null,
          '状态页读取异常：' + diagState.lastReadErr);
        showDevLogDiag('诊断：状态页读取异常 —— ' + diagState.lastReadErr);
        renderDiagBadge();
      });
  }

  // ★ 22:30：把状态页诊断现场包成 epas-like 对象送给统一上报入口。
  function pushDiagSnapshotSafe(kind, st, text) {
    pushDiagSnapshot({
      kind: kind,
      raw: [],
      raw6: [],
      pageInfo: st && st.pageInfo,
      imgLen: st && st.imgLen,
    }, text);
  }

  // ★ 22:30：设备日志面板在拿不到 DMS 计数时显示诊断原因，而不是停在「还没收到」。
  //   只在当前没有任何有效 DMS 数据时覆盖，避免把已经出现的真实日志挤掉。
  function showDevLogDiag(text) {
    if (S.devLog && S.devLog.hasDms) return;
    var box = $('devLog');
    if (box) box.textContent = text;
    setBadge('devLogBadge', '无状态页数据', 'err');
  }

  function startDiagPoll() {
    stopDiagPoll();
    if (!diagEnabled()) return;
    diagState.timer = setInterval(refreshDiagOnly, DIAG.intervalMs);
  }

  function stopDiagPoll() {
    if (diagState.timer) { clearInterval(diagState.timer); diagState.timer = null; }
  }

  function renderDiagBadge() {
    var b = $('diagBadge');
    if (!b) return;
    var hint = $('diagHint');
    if (!diagEnabled()) {
      setBadge('diagBadge', '已关闭', '');
      if (hint) hint.textContent = '实时回传已关闭。仍可手动点「刷新状态」。\n' + diagDetailLine();
      return;
    }
    if (!S.connected) {
      setBadge('diagBadge', '未连接', '');
      if (hint) hint.textContent = diagDetailLine();
      return;
    }
    if (diagState.lastErr) {
      setBadge('diagBadge', '上报失败', 'err');
      if (hint) hint.textContent = '上报失败：' + diagState.lastErr + '（已成功 ' + diagState.sent + ' 条）\n' + diagDetailLine();
      return;
    }
    if (diagState.sent > 0) {
      setBadge('diagBadge', '已上报 ' + diagState.sent, 'ok');
      if (hint) hint.textContent = diagDetailLine();
      return;
    }
    setBadge('diagBadge', '等待中', '');
    if (hint) hint.textContent = diagDetailLine();
  }

  // ★ 22:25：把轮询内部状态直接摊在页面上，避免再次靠猜。
  function diagDetailLine() {
    var d = diagState;
    var ago = d.lastReadAt ? Math.round((Date.now() - d.lastReadAt) / 1000) + 's前' : '从未';
    return '轮询=' + (d.timer ? '在跑' : '未启动') +
      ' · 读状态=' + ago + (d.lastReadAt ? (d.lastReadOk ? '成功' : '失败') : '') +
      ' · kind=' + (d.lastKind || '-') +
      ' · 上报 ' + d.sent + '成功/' + d.failed + '失败' +
      (d.inflight ? ' · 正在上报' : '');
  }

  // ── 0x370 EPAS 面板 ─────────────────────────────────────────────────
  // 数据来自状态页第 5 页。两种格式（见 xtbox-protocol.js decodeStatus）：
  //   kind='sniff' 旧侦察版（只收不发）
  //   kind='diag'  诊断版（注入 + 全量门控快照）—— 能定位「卡在哪一层」
  function renderEpas(e) {
    var box = $('epasBox');
    if (!box) return;
    var hd = box.previousElementSibling;
    var note = box.nextElementSibling;
    function show(on) {
      [hd, box, note].forEach(function (n) { if (n) n.classList[on ? 'remove' : 'add']('hidden'); });
    }
    if (!e) { show(false); return; }
    show(true);

    // ★ all5：DMS 计数在第 5 页（pg5[0]=HIT / pg5[1]=CLR），直接喂给调试日志面板。
    //   为什么不用 D1：D1 是固件主动推的帧，dms_logfield 基线上它是否真在发没有实证；
    //   状态页只要 BLE 连着就每 2 秒读一次，是确定能看到的路。
    // ★ 2026-12-12 22:20：去掉固件 ID 正则。只要状态页真的带出了 pg5dms，
    //   那就是有效数据；否则用户在网页上没选中固件条目时，日志面板照样空白。
    if (e.pg5dms) {
      S.devLog = {
        src: 'pg5', at: Date.now(), hasDms: true,
        dmsHit: e.pg5dms.hit, dmsClr: e.pg5dms.clr,
        flags: e.flags | 0, cnt: 0, mux: 1, lvl: 0,
      };
      renderDevLog();
    }

    // ★ 2026-12-12：渲染函数若因某个分支字段缺失抛错，旧代码会直接跳过
    //   后面的 pushDiagSnapshot，表现成「实时回传一直等待中」。
    //   上报是观测链路，不能被展示逻辑拖死；这里兜底后照常上报。
    try {
      renderEpasInner(e, box);
    } catch (err) {
      box.textContent = '面板渲染失败：' + (err && err.message || err) +
        '\n第6页原始字节：' + (e.raw6 || []).map(function (v) {
          return ('0' + (v & 0xFF).toString(16).toUpperCase()).slice(-2);
        }).join(' ');
      log('EPAS 面板渲染失败：' + (err && err.message || err), 'err');
    }
    // ★ 渲染完再上报：text 字段带的就是「用户看到的那一屏」，事后比对最直观。
    //   直接取 box.textContent 而不是重新拼一遍，避免两套逻辑各写各的漂移。
    pushDiagSnapshot(e, box.textContent);
  }

  function renderEpasInner(e, box) {
    if (e.kind === 'diag') { renderEpasDiag(e, box); return; }
    if (e.kind === 'tsldiag' || e.kind === 'tsldiag5' || e.kind === 'tsldiag9' ||
        (e.kind === 'tsldiag10' || e.kind === 'tsldiag11' || e.kind === 'tsldiag12' || e.kind === 'tsldiag13' || e.kind === 'tsldiag14' || e.kind === 'tsldiag14' || e.kind === 'tsldiag13') ||
        e.kind === 'tsldiagRaw') {
      renderEpasTsl(e, box); return;
    }
    if (e.kind === 'tsummon1') { renderEpasSummon1(e, box); return; }
    if (e.kind === 'tsummon16') { renderEpasSummon16(e, box); return; }

    var d = (e.torqueHi << 8) | e.torqueLo;
    var lines = [];
    var hxp = function (v) { return ('0' + ((v | 0) & 0xFF).toString(16).toUpperCase()).slice(-2); };

    // 原始第 5 页：任何固件版本都先打出来，避免再出现「面板显示一套、
    // 车上跑的是另一套」这种自欺欺人的情况。
    if (e.raw) {
      var rp = [];
      for (var ri = 0; ri < 12; ri++) rp.push(hxp(e.raw[ri]));
      lines.push('前端 FE-D11-1207   ·   第5页 magic 0x' + hxp(e.raw[9]));
      lines.push('原始页 12B     : ' + rp.join(' '));
      if (e.raw6) {
        var r6p = [];
        for (var r6i = 0; r6i < 12; r6i++) r6p.push(hxp(e.raw6[r6i]));
        lines.push('第6页 12B      : ' + r6p.join(' ') +
                   '   (magic 0x' + hxp(e.raw6[9]) + ')');
      }
      lines.push('');
    }

    // ★ magic 0x2D('-') 是 PAGEROUTE 桩写的 NEVER 标记（build_0370_tsldiag4.py:82
    //   `NEVER = 0x2D`），语义是「DIAGFILL 从未执行过」，**不是**「固件没刷上」。
    //   而 DIAGFILL 挂在 `bl h370` 入口，只有 DISP3702 判定 ID==0x370 才执行。
    //   所以 0x2D 唯一的含义是：一帧 0x370 都没被分派到 h370。
    //   旧代码把它并进 tsldiag 分支套 0 值读数和【A 类】，等于用一句猜测
    //   盖住了中间缺失的三层信息。
    if (!e.present) {
      lines.push('【固件状态】注入型固件在跑，但一帧 0x370 都没收到');
      lines.push('  → magic 0x2D 是 PAGEROUTE 桩写的「从未」标记（NEVER = 0x2D），');
      lines.push('    含义是 DIAGFILL 从未执行 —— 固件刷上了，别去重刷。');
      lines.push('  → DIAGFILL 挂在 bl h370 入口，只有 ID == 0x370 才会被调用；');
      lines.push('    收不到 0x370，第 5 页就永远填不上。这是这版固件的诊断盲区。');
      lines.push('');
      lines.push('【物理层】此刻总线没有 0x370');
      lines.push('  → 0x370 是 EPAS3S_sysStatus（100 Hz）。确认盒子接着车、且车上电。');
      lines.push('  → 拆机实测：CAN1 = X179 13/14（Chassis CAN），CAN2 = X179 9/10（Vehicle CAN）。');
      lines.push('  → 0x370 滤波器写在 bank12；CAN2SBC=0x0E ⇒ bank0..13 全归 CAN1，CAN2 无 bank 收不到帧。');
      lines.push('  → 所以 rx370=0 时优先查 13/14 接线与车上电，不要按旧文档去换 9/10。');
      box.textContent = lines.join('\n');
      return;
    }

    lines.push('0x370 收帧计数   : ' + e.cnt + (e.cnt === 0 ? '   ✗ 一帧都没收到' : '   ✓ 在收'));
    lines.push('counter 低 4 位  : 0x' + e.counter.toString(16));
    lines.push('byte0 status     : 0x' + e.status.toString(16));
    lines.push('力矩 raw         : ' + d + '  (hi=0x' + e.torqueHi.toString(16) + ' lo=0x' + e.torqueLo.toString(16) + ')');
    lines.push('校验自检命中     : ' + e.ckOk + (e.cnt > 0 ? (e.ckOk > 0 ? '   ✓ 算法对' : '   ✗ 校验算法不符') : ''));
    lines.push('DLC              : ' + e.dlc + (e.dlc === 8 ? '  ✓' : '  ⚠ 应为 8'));
    lines.push('byte4 高位       : 0x' + e.hol.toString(16) + '   (handsOnLevel 在 bit7:6)');
    lines.push('状态             : ' + (e.present ? '已收到 0x370' : '从未收到（总线归属或滤波未生效）'));
    box.textContent = lines.join('\n');
    setBadge('epasBadge', e.cnt === 0 ? '无 0x370' : '在收', e.cnt === 0 ? 'err' : 'ok');
  }

  // 诊断版：把「不生效」自动归类到 A/B/C/D 四种故障
  function renderEpasDiag(e, box) {
    var hex2 = function (v) { return ('0' + (v & 0xFF).toString(16).toUpperCase()).slice(-2); };
    var L = [];
    L.push('── 接收 ──────────────────────────');
    L.push('rx370  收帧计数 : ' + e.rx370 + (e.rx370 === 0 ? '   ✗ 一帧都没收到' : '   ✓ 在收'));
    L.push('  来自 CAN1     : ' + e.rxCan1 + '  (r1 实为 CAN 基址，此计数不可信)');
    L.push('  来自 CAN2     : ' + e.rxCan2 + '  (恒等于 rx370，不足以反推物理针脚；实际走 CAN1=13/14)');
    L.push('');
    L.push('── 门控（三个都要满足才注入）────────');
    L.push('① bit7 开关      : ' + (e.bit7 ? '1  ✓ 已开' : '0  ✗ 没开 —— 页面上去勾「0x370 模拟力矩 AP 免打扰」'));
    L.push('② AP 接管 b4     : ' + e.apB4 + (e.apB4 ? '  ✓' : '  ✗ 0 = AP 未接管（要开 AP 才会注入）'));
    L.push('③ DAS 状态 b8    : ' + e.apB8 + (e.apB8 >= 3 && e.apB8 <= 6 ? '  ✓ 在 {3,4,5,6}' : '  ✗ 不在 {3,4,5,6}'));
    L.push('');
    L.push('── 注入 ──────────────────────────');
    L.push('tx370  注入计数 : ' + e.tx370 + (e.tx370 === 0 ? '   ✗ 一次都没发' : '   ✓ 在发'));
    L.push('DLC              : ' + e.dlc + (e.dlc === 8 ? '  ✓' : '  ⚠ 应为 8'));
    L.push('checksum 自检    : ' + e.ckOk + (e.rx370 > 0 ? (e.ckOk > 0 ? '  ✓ +0x73 常量正确' : '  ✗ +0x73 常量可能错了') : ''));
    L.push('payload[4]       : 0x' + hex2(e.hol) + '   (handsOnLevel 在 bit7:6)');
    L.push('counter 低 4 位  : 0x' + e.counter.toString(16));
    L.push('');

    // ── 自动判定 ──
    var verdict, badge, badgeCls;
    if (e.rx370 === 0) {
      verdict = [
        '【A 类】车上没有 0x370，或不在盒子接的那条 CAN 上。',
        '  → 这台车的 0x370 可能不在当前接的这条线上。',
        '  → 换另一路 CAN 试（把 9/10 与 13/14 对调），或这个方案在这台车上走不通。',
      ];
      badge = '收不到 0x370'; badgeCls = 'err';
    } else if (e.tx370 > 0) {
      if (e.ckOk === 0) {
        verdict = [
          '【D 类】在注入，但 checksum 自检一次都没命中。',
          '  → +0x73 这个常量对这台车不成立，整帧会被 DAS 判无效丢掉。',
          '  → 需要抓一帧真 0x370 反推 checksum 常量。',
        ];
        badge = 'checksum 不符'; badgeCls = 'err';
      } else {
        verdict = [
          '【注入正常】rx370 和 tx370 都在涨，checksum 也对。',
          '  → 固件侧没问题。若车机仍弹「请轻扭方向盘」，说明：',
          '  → ① DAS 不只看扭矩（可能还看 handsOnLevel / 其它帧）',
          '  → ② 这台车固件版本的手扶检测阈值/逻辑与假设不同',
          '  → ③ 盒子发的帧没被 DAS 采纳（总线归属或时序问题）',
        ];
        badge = '注入正常'; badgeCls = 'ok';
      }
    } else if (!e.bit7) {
      verdict = [
        '【B 类】0x370 收到了，但 bit7 开关没开。',
        '  → 页面「设备状态」里勾上「0x370 模拟力矩 AP 免打扰」，等 1 秒再刷新。',
      ];
      badge = '开关没开'; badgeCls = 'err';
    } else {
      verdict = [
        '【C 类】开关开了，但 AP 状态门控没过，所以不注入。',
        '  → ② b4 = ' + e.apB4 + '（0 表示 AP 没接管 → 要先开 AP）',
        '  → ③ b8 = ' + e.apB8 + '（要在 {3,4,5,6}，8=WARN / 9=FAULT 会被排除）',
        '  → 开着 AP 再刷新一次看这两个值。',
      ];
      badge = '门控没过'; badgeCls = 'err';
    }
    L.push('━━ 判定 ━━━━━━━━━━━━━━━━━━━━━━━━');
    verdict.forEach(function (v) { L.push(v); });

    box.textContent = L.join('\n');
    setBadge('epasBadge', badge, badgeCls);
  }

  // TSL9 方案诊断（0370tsldiag）：A/B/C/D/E 五类故障自动归类
  // ══════════════════════════════════════════════════════════════════
  // summon1：召唤「不限距离」——把车的 GPS 坐标镜像成手机坐标
  //   原理（DBC 2025.20.8 / 2026.26.6.5，CH 总线）：
  //     0x309 UI_locationStatus      车 GPS   1 Hz  GTW
  //     0x3DB UI_phoneLocationStatus 手机 GPS 1 Hz  GTW
  //   两条报文 8 字节布局完全一致（lat 28bit@0 / lon 29bit@28 / 第三字段 7bit@57），
  //   无 counter、无 checksum。把 0x309 的字节原样发成 0x3DB ⇒ 距离恒 0。
  // ══════════════════════════════════════════════════════════════════
  function renderEpasSummon1(e, box) {
    var L = [];
    var hx = function (v) { return ('0' + ((v | 0) & 0xFF).toString(16).toUpperCase()).slice(-2); };
    var raw = '';
    if (e.raw6 && e.raw6.length >= 12) {
      var a = [];
      for (var i = 0; i < 12; i++) a.push(hx(e.raw6[i]));
      raw = a.join(' ');
    }
    L.push('前端 FE-S15-1745  ·   第6页 magic 0xDA（召唤 · summon15 autoSummonEnable 置 1）');
    L.push('第6页 12B      : ' + raw);
    L.push('');
    L.push('── 坐标镜像链路 ──────────────────');
    L.push('0x309 收帧     : ' + e.sum309 +
           (e.sum309 > 0 ? '   ✓ 车 GPS 在刷新' : '   ✗ 一帧都没收到'));
    L.push('0x3DB 收帧     : ' + e.sum3db +
           (e.sum3db > 0 ? '   ✓ 车在发手机位置' : '   — 恒 0（本车不发这一帧，正常）'));
    L.push('手机坐标策略    : = 车当前坐标（连续镜像，无偏移、不冻结）');
    L.push('补发触发       : ' + e.sumTx + ' 次（0x3DB 镜像，每次连发 3 帧）');
    L.push('发送成功       : ' + e.sumOk +
           (e.sumOk > 0 ? '   ✓ 返回 mailbox 号 0/1/2 都算成功（应 ≈4×触发）' : '   ✗ 一帧都没进 mailbox'));
    L.push('发送失败       : ' + e.sumFail +
           (e.sumFail > 0 ? '   ✗ 返回 4 = 三个 mailbox 全满' : '   ✓ 0'));
    L.push('最近 mailbox 号: ' + e.sumRet +
           (e.sumRet === 4 ? '   ✗ 全满' : '   ✓ 正常（0/1/2）'));
    L.push('');
    L.push('── ★ 召唤指令流（0x3F8）────────────');
    L.push('0x3F8 收帧     : ' + e.sum3f8 +
           (e.sum3f8 > 0 ? '   ✓ 车机在发 UI_driverAssistControl' : '   ✗ 一帧都没收到（槽3 没装上？）'));
    if (typeof e.f8b0 === 'number') {
      var hb = (e.f8b0 >> 2) & 3;
      var apReq = e.f8b0 & 1;
      var autoSum = (e.f8b1 >> 2) & 1;
      L.push('byte0 / byte1  : 0x' + hx(e.f8b0) + ' 0x' + hx(e.f8b1));
      L.push('autopilotControlRequest : ' + apReq + (apReq ? '   ✓ 有控制请求' : ''));
      L.push('★ summonHeartbeat       : ' + hb +
             (hb > 0 ? '   ✓ 车机收到了「按住」' : '   ✗ 心跳为 0 —— 按住没传到车机'));
      L.push('autoSummonEnable        : ' + autoSum + (autoSum ? '   ✓' : ''));
    }
    L.push('0x3F8 已回发   : ' + e.f8out +
           (e.f8out > 0 ? '   ✓ 每帧都回发（只改 bit10）' : '   — 还没回发过'));
    if (typeof e.f8b4 === 'number') {
      L.push('byte4          : 0x' + hx(e.f8b4) +
             '   UI_summonReverseDist = ' + (e.f8b4 & 0x3F) + '（低 6 位，DBC bit32-37）');
    }
    L.push('');
    L.push('── 判读 ─────────────────────────');
    if (e.sum309 === 0) {
      L.push('【一帧 0x309 都没收到】链路没起来：查 CAN2=13/14 接线、车是否上电。');
    } else if (e.sum3f8 === 0) {
      L.push('【0x3F8 一帧没进来】bank0x0a 空槽没装上，或 0x3F8 不在 13/14。');
    } else if (e.sumOk === 0) {
      L.push('【收到 0x309 但一帧没发出去】返回 4 = 三个 mailbox 全满，降频或加大间隔。');
    } else if (e.sum3f8 === 0) {
      L.push('【0x3F8 一帧没进来】本版把 0x3F8 放进 bank0x0a 的空槽（0x145 原位），');
      L.push('  若仍是 0：0x3F8 不在这条总线上，或 bank0x0a 第二槽不可用。');
    } else if (typeof e.f8b1 === 'number' && ((e.f8b1 >> 2) & 1) === 0) {
      L.push('【★ autoSummonEnable = 0（原值）】');
      L.push('  车机从来没被告知「自动召唤可用」，所以只闪灯不动。');
      L.push('  → 本版每帧把 bit10 置 1 回发；若 App 侧行为有变化，说明这一位是关键。');
    } else {
      L.push('【心跳有值但车不动】指令流通了，卡在车侧前置条件：');
      L.push('  1. USS 障碍（前后有墙/车）、驻车状态、手机 BLE 近场验证；');
      L.push('  2. 车动一段就断（≈35 m 一次）属车侧行为，重新点按钮可继续；');
      L.push('  3. 测试请站到车外、车门全关、车内无人。');
    }
    L.push('');
    L.push('注：本版不写第 5 页（0x370 力矩方案已废弃），第5页全 0 属正常。');
    box.textContent = L.join('\n');
  }

  function renderEpasSummon16(e, box) {
    var L = [];
    var hx = function (v) { return ('0' + ((v | 0) & 0xFF).toString(16).toUpperCase()).slice(-2); };
    var raw = '';
    if (e.raw6 && e.raw6.length >= 12) {
      var a = [];
      for (var i = 0; i < 12; i++) a.push(hx(e.raw6[i]));
      raw = a.join(' ');
    }
    L.push('前端 FE-S16-0930  ·   第6页 magic 0xDB（summon16 · 0x3FD mux=1 召唤 EU 解锁）');
    L.push('第6页 12B      : ' + raw);
    L.push('');
    L.push('── ★ 召唤解锁链路（0x3FD UI_autopilotControl）──');
    L.push('0x3FD 收帧     : ' + e.c3fd +
           (e.c3fd > 0 ? '   ✓ 车机在发这一帧' : '   ✗ 一帧都没收到 —— 召唤解锁无从谈起'));
    L.push('最近一次 mux   : ' + e.fdmux +
           (e.fdmux === 1 ? '   ✓ =1，本版只改 mux1（bit19 清 / bit47 置）'
                          : '   ✗ ≠1，本版不改帧 —— 召唤字段可能不在 mux1'));
    L.push('已改写并回发   : ' + e.fdout + ' 帧（饱和 31）' +
           (e.fdout > 0 ? '   ✓ 解锁帧已注入'
                        : (e.fdmux === 1 ? '   ✗ mux 对但没发出去（看 mailbox 是否全满）'
                                         : '   — mux 不为 1，未注入')));
    L.push('注入内容       : bit19 清零（EU 召唤限制）+ bit47 置位（summon enable）');
    L.push('校验           : payload[7] = sum(payload[0..6]) & 0xFF（种子 0xFD+0x03≡0，已重算）');
    L.push('');
    L.push('── 坐标镜像链路（0x309 → 0x3DB）──────────');
    L.push('0x309 收帧     : ' + e.sum309 +
           (e.sum309 > 0 ? '   ✓ 车 GPS 在刷新' : '   ✗ 一帧都没收到'));
    L.push('0x3DB 收帧     : ' + e.sum3db +
           (e.sum3db > 0 ? '   ✓ 车在发手机位置' : '   — 恒 0（本车不发这一帧，正常）'));
    L.push('补发触发       : ' + e.sumTx + ' 次（每次连发 3 帧）');
    L.push('发送成功       : ' + e.sumOk +
           (e.sumOk > 0 ? '   ✓ 返回 mailbox 号 0/1/2 都算成功' : '   ✗ 一帧都没进 mailbox'));
    L.push('发送失败       : ' + e.sumFail +
           (e.sumFail > 0 ? '   ✗ 返回 4 = 三个 mailbox 全满' : '   ✓ 0'));
    L.push('最近 mailbox 号: ' + e.sumRet +
           (e.sumRet === 4 ? '   ✗ 全满' : '   ✓ 正常（0/1/2）'));
    L.push('');
    L.push('── 召唤指令流（0x3F8）──────────────────');
    L.push('0x3F8 收帧     : ' + e.sum3f8 +
           (e.sum3f8 > 0 ? '   ✓ 车机在发 UI_driverAssistControl' : '   ✗ 一帧都没收到'));
    if (typeof e.f8b0 === 'number') {
      var hb = (e.f8b0 >> 2) & 3;
      var apReq = e.f8b0 & 1;
      L.push('byte0          : 0x' + hx(e.f8b0));
      L.push('autopilotControlRequest : ' + apReq + (apReq ? '   ✓ 有控制请求' : ''));
      L.push('summonHeartbeat        : ' + hb +
             (hb > 0 ? '   ✓ 车机收到了「按住」' : '   ✗ 心跳为 0 —— 按住没传到车机'));
    }
    L.push('0x3F8 已回发   : ' + e.f8out +
           (e.f8out > 0 ? '   ✓ 每帧都回发（只改 bit10 autoSummonEnable）' : '   — 还没回发过'));
    L.push('');
    L.push('── 判读 ─────────────────────────');
    if (e.c3fd === 0) {
      L.push('【0x3FD 一帧都没收到】本版的核心改动完全没生效。');
      L.push('  查：0x3FD 是否在 13/14 总线上、滤波器 bank 是否装上。');
    } else if (e.fdmux !== 1) {
      L.push('【★ mux ≠ 1，本版未注入】收到 0x3FD 但 mux 恒为 ' + e.fdmux + '。');
      L.push('  社区规则的召唤字段在 mux1；若本车不是 1，需重新确认 DBC 后再做 summon17。');
    } else if (e.fdout === 0) {
      L.push('【mux=1 但一帧没回发】SEND_FN 一直返回 4（三个 mailbox 全满）。');
      L.push('  → 降频或加大帧间隔后重试。');
    } else {
      L.push('【★ 解锁帧已注入】bit19 清零 + bit47 置位 + 校验已重算。');
      L.push('  若 App 仍报「召唤功能不可用」：');
      L.push('  1. 先在车机里把「召唤」开关关掉再打开（连续失败会自锁）；');
      L.push('  2. 站到车外、四门全关、车内无人再按；');
      L.push('  3. 仍不行 → 车侧前置条件（USS / 驻车 / BLE 近场），CAN 碰不到。');
    }
    L.push('');
    L.push('注：本版仍保留 summon15 的两项行为 —— 0x3F8 bit10 无条件置位、0x3DB 车坐标镜像。');
    L.push('    其中「手机坐标 ≡ 车坐标 → 距离恒 0」与远距离召唤目标本身矛盾（已知，未改）。');
    box.textContent = L.join('\n');
  }

  function renderEpasTsl(e, box) {
    var L = [];
    // ★ 前端指纹：面板顶部直接打出这一行。
    //   作用不是好看，而是**排除缓存**——判断「改了前端却没生效」的唯一硬证据。
    var FE_VER = (e.snapshot && (e.snapshot.phaseRaw === 0x8A2 || e.snapshot.phaseRaw === 0x762))
               ? 'FE-D16-0810'
               : (e.kind === 'tsldiag13' ? 'FE-D13-1900'
               : (e.p5canValid === false ? 'FE-D12-1830'
               : (e.snapshot ? 'FE-D12-1208' : 'FE-D11-1207')));
    var hx = function (v) { return ('0' + ((v | 0) & 0xFF).toString(16).toUpperCase()).slice(-2); };

    // 原始第 5 页 12 字节：绕过所有 magic 分支，永远显示真值。
    var rawLine = 'n/a';
    if (e.raw && e.raw.length >= 12) {
      var parts = [];
      for (var i = 0; i < 12; i++) parts.push(hx(e.raw[i]));
      rawLine = parts.join(' ');
    }
    L.push('前端 ' + FE_VER + '   ·   第5页 magic 0x' + hx(e.raw ? e.raw[9] : 0) +
           (e.kind === 'tsldiagRaw' ? '   ⚠ 未识别' : '') +
           (e.raw6 ? '   ·   第6页 magic 0x' + hx(e.raw6[9]) : ''));
    L.push('原始页 12B     : ' + rawLine);
    if (e.raw6) {
      var r6 = [];
      for (var j = 0; j < 12; j++) r6.push(hx(e.raw6[j]));
      L.push('第6页 12B      : ' + r6.join(' '));
    }
    L.push('');
    L.push('── 接收 ──────────────────────────');
    L.push('rx370  收帧计数 : ' + e.rx370 + (e.rx370 === 0 ? '   ✗ 一帧都没收到' : '   ✓ 在收'));
    if (e.kind === 'tsldiag5' || e.kind === 'tsldiag9' || e.kind === 'tsldiag10' ||
        e.kind === 'tsldiag11' || e.kind === 'tsldiag12' || e.kind === 'tsldiag13' || e.kind === 'tsldiag14' || e.kind === 'tsldiag14') {
      // ★ 拆机实测：CAN1 = X179 13/14（Chassis CAN），CAN2 = X179 9/10（Vehicle CAN）。
      //   h370/h331 的 r1 是 CAN 基址（SEND_FN @0x0801772D: r0=CAN 基址, r1=帧指针），
      //   `ldr r0,[r5]` 读的是该基址上的 MCR，永远 ≠ 0x40006400 ⇒ 旧 rxCan2 恒等于 rx370。
      //   CAN2SBC=0x0E 且从未被改写 ⇒ bank0..13 全归 CAN1，0x370 只可能从 CAN1(13/14) 进来。
      L.push('  总线(推定)    : CAN1 = 13/14 = Chassis CAN   ✓');
      L.push('  来源计数      : rx370=' + e.rx370 + '（diag11 第5页不带 rxCan1/rxCan2，看第6页两路状态交叉验证）');
    } else {
      L.push('  来自 CAN1     : ' + e.rxCan1 + '  (r1 实为 CAN 基址，此计数不可信)');
      L.push('  来自 CAN2     : ' + e.rxCan2 + '  (恒等于 rx370，不足以反推物理针脚；实际走 CAN1=13/14)');
    }
    L.push('');
    L.push('── 收帧 checksum 校验（TSL9 做法）──');
    L.push('ckok   通过     : ' + e.ckOk + (e.ckOk > 0 ? '   ✓ +0x73 常量正确' : (e.rx370 > 0 ? '   ✗ 一次都没通过' : '')));
    L.push('ckbad  不符     : ' + e.ckBad + (e.ckBad > 0 ? '   ⚠ ' + e.ckBad + ' 帧被拒（直接放行，不注入）' : '   ✓'));
    L.push('');
    L.push('── 门控（三个都要满足才注入）────────');
    L.push('① bit7 开关      : ' + (e.bit7 ? '1  ✓ 已开' : '0  ✗ 没开 —— 页面上去勾「0x370 模拟力矩 AP 免打扰」'));
    L.push('② AP 接管 b4     : ' + e.apB4 + (e.apB4 ? '  ✓' : '  ✗ 0 = AP 未接管（要开 AP 才会注入）'));
    if (e.b8Packed === false) {
      // ★★ 2026-12-07 18:30 反汇编确证：diag10/11/12 的 pack 只有 bit0(bit7) + bit1(b4)，
      //   PROLOGUE @0x08016AFA..0x08016B18 从未读写 b8 → 前端恒解析为 0。
      //   实测 170+222+46 条 b8 全 0 而 tx370 持续增长，t 值就是证据：注入一直在进行。
      //   门控第三道（CTX+0xB8 ∈ {3,4,5,6}）确实存在，但它通过与否**没被上报**。
      L.push('③ DAS 状态 b8    : 未打包（此 0 是假的，不可判读）');
      L.push('  ↑ 固件只把 bit7/b4 打进 pack，b8 从未写入。');
      L.push('    门控三道（bit7 / b4 / b8∈{3,4,5,6}）是否全过，看 tx370 是否在涨：');
      L.push('    涨 = 全过；恒 0 = 卡在某一道。');
    } else if (e.kind === 'tsldiag10') {
      L.push('③ DAS 状态 b8    : ' + e.apB8 + (e.apB8 >= 3 && e.apB8 <= 6
        ? '  ✓ 在 {3,4,5,6}' : '  ⚠ 快照时 AP 已退出（看 b4=' + e.apB4 + ' 交叉判读）'));
    } else if (e.kind === 'tsldiag9') {
      // ★ tsldiag9 的 +6 是「本次上电以来的最大值」，不是刷新那一刻的实时值。
      //   AP 退出后它仍停在 3/4/5/6，这样就不会再把「AP 接管过但已退出」
      //   误判成「门控从来没过」。
      L.push('③ DAS 状态 b8max : ' + e.apB8 + (e.apB8 >= 3 && e.apB8 <= 6
        ? '  ✓ 接管过（复位前不回落）' : '  ✗ 本次上电从未进 {3,4,5,6} —— 开 AP 再读'));
    } else {
      L.push('③ DAS 状态 b8    : ' + e.apB8 + (e.apB8 >= 3 && e.apB8 <= 6 ? '  ✓ 在 {3,4,5,6}' : '  ✗ 不在 {3,4,5,6}'));
    }
    L.push('');
    L.push('── 注入 ──────────────────────────');
    if ((e.kind === 'tsldiag10' || e.kind === 'tsldiag11' || e.kind === 'tsldiag12' || e.kind === 'tsldiag13' || e.kind === 'tsldiag14' || e.kind === 'tsldiag14' || e.kind === 'tsldiag13')) {
      // ══════════════════════════════════════════════════════════════
      // ★ tsldiag10/11 核心：CAN 控制器自己的账本。
      //   diag9 实测 txfail 全程 0（帧 100% 进了 mailbox）但 Δwin 恒 0，
      //   txfail 是软件层判据；总线无 ACK 是硬件层错误，txfail 完全不计。
      //   这里搬上页的是 CAN_ESR / CAN_MSR / CAN_TSR 三个寄存器。
      // ══════════════════════════════════════════════════════════════
      var LEC_TXT = ['000 无错误', '001 Stuff Error', '010 Form Error',
                     '011 ACK Error（无节点应答）', '100 Bit recessive',
                     '101 Bit dominant', '110 CRC Error', '111 软件置位'];
      if (e.p5canValid === false) {
        // ★★ 第5页 CAN 字段作废（2026-12-07 18:30 反汇编确证）
        //   PROLOGUE @0x08016AC6 `ldr r1,[r5]`：r5 是 CAN 基址，[r5] 取到 MCR(≈0x10000)，
        //   再 `ldr r3,[r1,#0x18]` = 读 0x00010018（Flash 别名区末字）→ 恒定常量。
        //   实测 lec=4 / tec=240 / esrFlg=0x0F 在 438 条里完全不变，与第6页 0/0/0 冲突。
        L.push('── CAN 硬件状态（★第5页字段已作废）────');
        L.push('  固件 bug：PROLOGUE 把 CAN 基址当指针（ldr r1,[r5] → 读 [0x00010018]），');
        L.push('  第5页 lec/tec/EWGF/EPVF/BOFF/INAK 是 Flash 常量，恒定 '
               + e.lec + '/' + e.tec + '，与总线无关。');
        L.push('  → 别据此判「总线挂了 / 帧从未上总线」。真实状态只看第6页两路直读。');
        L.push('  terr/txfail 来自独立 RAM(0x200050B5/B3)，仍然可信：' + e.terr + ' / ' + e.txfail);
      } else {
        L.push('── CAN 硬件状态（本版核心）──────────');
        L.push('CAN_ESR.LEC 最后错误码 : ' + (LEC_TXT[e.lec] || e.lec) +
               (e.lec === 3 ? '   ★★ 帧从未上总线' : (e.lec === 0 ? '   ✓' : '   ⚠')));
        L.push('CAN_ESR.TEC 发送错误计数 : ' + e.tec +
               (e.tec > 0 ? '   ⚠ 物理层有错误' : '   ✓ 零错误'));
        L.push('CAN_TSR.TERR0 发送失败 : ' + e.terr +
               (e.terr > 0 ? '   ✗ 硬件判发送失败 ' + e.terr + ' 次' : '   ✓ 硬件确认全部成功'));
        if (e.kind === 'tsldiag11' || e.kind === 'tsldiag12' || e.kind === 'tsldiag13' || e.kind === 'tsldiag14' || e.kind === 'tsldiag14') {
          L.push('  ↑ terr/txfail 已改为 DIAGFILL5 每帧落页，门控失败也不再串成 oriP6/oriP2');
        }
        L.push('  EWGF 错误警告 : ' + (e.ewgf ? '1  ⚠' : '0  ✓') +
               '    EPVF 错误被动 : ' + (e.epvf ? '1  ⚠' : '0  ✓') +
               '    BOFF 总线关闭 : ' + (e.boff ? '1  ✗ 已脱离总线' : '0  ✓'));
        L.push('CAN_MSR  INAK 初始化 : ' + (e.inak ? '1  ✗ 卡在初始化模式，发不出任何帧' : '0  ✓') +
               '    SLAK 睡眠 : ' + (e.slak ? '1  ✗ 卡在睡眠模式' : '0  ✓'));
      }
      L.push('');
      var txTry10 = e.tx370 + e.txfail;
      var failRate10 = txTry10 > 0 ? Math.round(e.txfail * 100 / txTry10) : 0;
      L.push('tx370  成功进 mailbox : ' + e.tx370 + (e.tx370 === 0 ? '   ✗ 一帧都没进硬件' : '   ✓'));
      L.push('txfail 发送失败(软件层) : ' + e.txfail +
             (e.txfail === 0 ? '   ✓ 无失败' : '   ✗ 无空闲 mailbox') +
             '    失败率 ' + failRate10 + '%');
      L.push('win    窗口外          : ' + e.win + '   (原扭矩不在 ±0.89 Nm 内，不注入)');
      L.push('gated  门控拒          : ' + e.gated + '   (AP 未接管期到达的帧，属正常)');
      L.push('');
      // ★ 软件层 vs 硬件层正交说明 —— 这是本版存在的理由
      L.push('── 软件层 vs 硬件层（两条独立判据）──');
      L.push('软件层 txfail = ' + e.txfail + '（TX 核心返回 4 = 三 mailbox 全忙）');
      L.push('硬件层 terr   = ' + e.terr + '（CAN_TSR.TERR0 = 帧在物理层发送失败）');
      L.push('  两者正交：mailbox 收下帧 ≠ 帧上了总线。');
      if (e.p5canValid === false) {
        // 第5页不可信时，硬件层判据改用「terr + 第6页两路直读」
        var c1 = e.can1 || {}, c2 = e.can2 || {};
        var hwClean = (e.terr | 0) === 0
          && (c1.lec | 0) === 0 && (c1.tec | 0) === 0 && !c1.boff && !c1.inak
          && (c2.lec | 0) === 0 && (c2.tec | 0) === 0 && !c2.boff && !c2.inak;
        if (e.txfail === 0 && hwClean) {
          L.push('  ✓ 两层都干净（terr=0 + 第6页两路 LEC/TEC/BOFF/INAK 全 0）：');
          L.push('    帧确实发上总线并被 ACK —— 卡点不在 CAN 侧，转向 DAS 消费侧。');
          L.push('    已知两个机制性原因：');
          L.push('    ① 并联补发 counter+1 → 真帧 n、注入帧 n+1、下一拍真帧 n+1 → 重复帧被去重；');
          L.push('    ② 4 相位表 2200/2230/1900/1866 均值 2049 = 0.00 Nm，25 Hz 抖动被低通滤除。');
        } else if (e.txfail === 0) {
          L.push('  ⚠ txfail=0 但硬件层有错 → 帧进了 mailbox 却没上总线。');
          L.push('     看第6页哪一路 LEC/TEC/BOFF/INAK 异常，先修那一路接线/终端电阻。');
        }
      } else if (e.txfail === 0 && (e.terr > 0 || e.lec === 3)) {
        L.push('  ★★ txfail=0 但硬件层报错 → 帧进了 mailbox 却没上总线，');
        L.push('     这正是「注入正常但车机仍提示请轻扭方向盘」的完整因果链。');
      } else if (e.txfail === 0 && e.terr === 0 && e.lec === 0) {
        L.push('  ✓ 两层都干净：帧确实发到总线并被 ACK。');
        L.push('    若 win 仍 ≈ 0 → 那是 CAN 控制器不收自发帧的正常行为（非故障），');
        L.push('    诊断应转向 DAS 侧：4 相位表平均 2050 = 0.00 Nm，25 Hz 抖动被低通滤除。');
      }
      L.push('');
      // ★ tsldiag11 新增：第 6 页给出两路控制器各自的状态，不再假定 0x370 恒走 CAN2。
      if ((e.kind === 'tsldiag11' || e.kind === 'tsldiag12' || e.kind === 'tsldiag13' || e.kind === 'tsldiag14' || e.kind === 'tsldiag14') && e.can1 && e.can2) {
        L.push('── 双控制器状态（第6页，' + (e.snapshot ? 'diag12' : 'diag11') + '）────────');
        var canLine = function (tag, c) {
          return tag + ' LEC=' + (LEC_TXT[c.lec] || c.lec) +
                 '  TEC=' + c.tec +
                 '  INAK=' + c.inak + ' SLAK=' + c.slak +
                 '  BRP=' + c.brp + '(预分频' + c.prescaler + ')';
        };
        L.push(canLine('CAN1', e.can1));
        L.push(canLine('CAN2', e.can2));
        if (e.bitrate) {
          L.push('波特率 静态反解 BTR=0x' + e.bitrate.btrStatic.toString(16).toUpperCase() +
                 ' → ' + e.bitrate.kbpsAt36MHz + ' kbit/s @36MHz（18 tq，预分频4）');
          L.push('两路 BRP 运行时 ' + e.can1.brp + '/' + e.can2.brp +
                 (e.bitrate.sameBrp ? '  ✓ 一致（两路配置相同）' : '  ⚠ 不一致 —— 有一路被改写'));
        }
        L.push('  ↑ 拆机实测 CAN1=13/14(CH)、CAN2=9/10(VH)；第5页无两路收帧计数，用第6页 LEC/TEC 交叉验证');
        L.push('');
      }
      // ★ diag12：把「实际发出去的那帧」摆出来 —— 无 CAN 分析仪时的盒内分析仪
      if (e.snapshot) {
        var isD14 = e.snapshot.phase != null;
        L.push('── ★注入帧快照（第6页 magic ' + (isD14 ? '0xD9，diag14' : '0xD7，diag12') + '）────');
        if (isD14) {
          var ph = e.snapshot.phase, pr = e.snapshot.phaseRaw;
          var nm = pr === 0x92E ? '+3.0' : pr === 0x8CA ? '+2.0'
                 : pr === 0x8A2 ? '+1.60' : pr === 0x762 ? '-1.60' : '?';
          L.push('phase   payload[3] = 0x' + hx(ph) + (pr
            ? '   → 0x' + pr.toString(16).toUpperCase() + ' (' + nm + ' Nm)  ✓ 波形在发'
            : '   ⚠ 不在已知相位表内 —— 相位表可能没改到'));
        } else {
          L.push('injHO   payload[4] = 0x' + hx(e.snapshot.ho) +
                 (e.snapshot.ho1 ? '   ✓ HO1 已置位（bit6=1）' : '   ✗ HO1 未置位'));
        }
        L.push('injCtr  payload[6] = 0x' + hx(e.snapshot.ctr) +
               '   低4位=' + (e.snapshot.ctr & 0x0F) + '（diag16 起与原帧同值，不再 +1）');
        L.push('injCk   payload[7] = 0x' + hx(e.snapshot.ck) + '   （+0x73 重算结果）');
        L.push('  ↑ 这是盒子实际发到 CAN1(13/14) 的那帧。相位在 0xA2/0x62 之间交替 =');
        L.push('    ±1.60 Nm（NAG 方案 1 原值），handsOnLevel 已抬到 2。');
        L.push('    magic 0xD6 = 门控未过或坏帧，此时快照无效。');
        L.push('');
      }
    } else if (e.kind === 'tsldiag9') {
      // ★ tsldiag9：tx370 口径已修正（先调 TX、检查返回值、再计数），
      //   并新增 txfail = TX 核心返回 4（三 mailbox 全忙）的次数。
      var txTry = e.tx370 + e.txfail;
      var failRate = txTry > 0 ? Math.round(e.txfail * 100 / txTry) : 0;
      L.push('tx370  成功进 mailbox : ' + e.tx370 + (e.tx370 === 0 ? '   ✗ 一帧都没进硬件' : '   ✓'));
      L.push('txfail 发送失败        : ' + e.txfail +
             (e.txfail === 0 ? '   ✓ 无失败' : '   ✗ 无空闲 mailbox，帧没上总线'));
      L.push('  发送失败率 = ' + e.txfail + '/' + txTry + ' = ' + failRate + '%' +
             (failRate >= 90 ? '   ★★ TX 通路死了' : (failRate >= 20 ? '   ⚠ mailbox 拥塞' : '   ✓')));
      L.push('win    窗口外          : ' + e.win + '   (原扭矩不在 ±0.89 Nm 内，不注入)');
      L.push('gated  门控拒          : ' + e.gated + '   (AP 未接管期到达的帧，属正常)');
      L.push('');
      // ★ 自帧回环核对 —— 本版存在的理由。
      //   4 相位注入值 2200/2230/1900/1870 全部落在窗口 [1961,2139] 之外，
      //   所以自己发的帧回到窗口门控必然被拒、必然计入 win。
      //   盒子是并联挂在总线上（不是 MITM 串接），自己发的帧应该能收回。
      var loopPct = e.tx370 > 0 ? Math.round(e.win * 100 / e.tx370) : 0;
      L.push('── 自帧回环核对（本版核心）────────');
      L.push('注入值全在窗口外 → 若帧真上了总线，win 应 ≈ tx370');
      L.push('  实测 win/tx370 = ' + e.win + '/' + e.tx370 + ' = ' + loopPct + '%' +
             (e.tx370 === 0 ? '' : (loopPct < 5 ? '   ★★ 一张都没收回' : '   ✓ 有回环')));
      if (e.tx370 > 0 && loopPct < 5) {
        L.push('  ▲ 帧进了 mailbox 但本机没收回 → 发送引脚/总线 ACK/收发器层面出问题：');
        L.push('    · CAN 无 ACK 时控制器不会重传，帧直接被丢弃（并联拓扑必须靠其它节点 ACK）');
        L.push('    · 盒子只接了 CANH/CANL 的接收，没接发送 / 收发器 TX 通道没使能');
        L.push('    · 该 CAN 控制器的 TX 引脚复用没配到实际针脚');
      }
      L.push('');
    } else {
      L.push('tx370  注入计数 : ' + e.tx370 + (e.tx370 === 0 ? '   ✗ 一次都没发' : '   ✓ 在发') +
             '   ⚠ 口径=「尝试」非「成功」');
      L.push('win    窗口外   : ' + e.win + '   (原扭矩不在 ±0.89 Nm 内，不注入)');
      L.push('gated  门控拒   : ' + e.gated + '   (AP 未接管期到达的帧，属正常)');
      L.push('');
      L.push('  ▲ tx370 在 h370 里是 `blx 0x0801772D` 之前自增（0x08018D8A），');
      L.push('    返回值 r0 被丢弃（0x08018DA4 只看 primask）。TX 核心无空闲 mailbox 时');
      L.push('    返回 4，但计数照涨 —— 所以这个数只保证「尝试过」，不保证「发出去」。');
      L.push('  → 刷 tsldiag9 固件：口径已修正，并新增 txfail + 自帧回环核对。');
    }

    // ★ tsldiag5：原帧 payload 直读。
    //   DIAGFILL 挂在 `bl h370` 之前，此刻帧对象还没被 h370 搬进 BUF370 改写，
    //   所以读到的是**车上原值**——这是不用 SWD 也能拿到的唯一窗口。
    var eacStatus = 0, holLevel = 0, eacErr = 0;
    if (e.kind === 'tsldiag5' || e.kind === 'tsldiag9') {
      var hx5 = hx;   // 复用函数开头的 hx，避免重复定义遮蔽
      eacStatus = e.oriP6 & 0xE0;
      holLevel = (e.oriP4 >> 6) & 0x03;
      eacErr = (e.oriP2 >> 4) & 0x0F;
      var holIssued = (e.oriP4 & 0x3F) | 0x40;   // h370 实际会写出的值
      L.push('── 原帧直读（h370 改写前，车身真值）──');
      L.push('payload[4]      : 0x' + hx(e.oriP4) + '   handsOnLevel(bit7:6) = ' + holLevel +
             (holLevel === 0 ? '   ← 「没扶」' : (holLevel === 3 ? '   ← 满级「已扶」' : '')));
      L.push('payload[6]      : 0x' + hx(e.oriP6) + '   eacStatus(bit7:5)    = 0x' + hx(eacStatus) +
             (eacStatus === 0x40 ? '   ✓ AP 主动控制态' : '   ✗ 不是 0x40'));
      if (e.kind === 'tsldiag9') {
        // tsldiag9 把 +0x0b 让给了 txfail，oriP2 不再上报。
        // 依据：139 条实测 eacErrorCode 全程为 0，窗口判定也已由 win 计数覆盖。
        L.push('payload[2]      : (tsldiag9 已让位给 txfail —— 139 条实测 eacErrorCode 全程为 0)');
      } else {
        L.push('payload[2]      : 0x' + hx(e.oriP2) + '   eacErrorCode(bit7:4) = ' + eacErr +
               (eacErr === 0 ? '   ✓ 无错误码' : '   ⚠ 非零，DAS 可能因此拒帧'));
      }
      L.push('我们发出的 [4]  : 0x' + hx(holIssued) + '   (= (原 & 0x3F) | 0x40，level 恒为 1)' +
             (holLevel >= 2 ? '   ⚠ 把 ' + holLevel + ' 降成了 1' : ''));
      L.push('');
    }

    // ★ 每个计数是独立的 u8，各自回绕，直接相加会得到 -256 这种假偏差。
    //   正确做法是模 256 不变式：
    //     ① (rx370 - gated) ≡ ckok + ckbad   门控放行的帧全部进了校验
    //     ② (ckok - tx370 - win) ≡ 0         校验通过后要么注入要么窗口拒
    var m8 = function (v) { return ((v % 256) + 256) % 256; };
    var d1 = m8(e.rx370 - e.gated - e.ckOk - e.ckBad);
    var d2 = m8(e.ckOk - e.tx370 - e.win);
    var ok1 = (d1 === 0 || d1 > 252), ok2 = (d2 === 0 || d2 > 252);
    L.push('自洽  ①(rx−gated)≡ckok+ckbad  ' + m8(e.rx370 - e.gated) + ' vs ' + m8(e.ckOk + e.ckBad) +
           (ok1 ? '   ✓' : '   ⚠ 差 ' + d1));
    L.push('       ②(ckok−tx−win)≡0        ' + d2 +
           (ok2 ? '   ✓' : '   ⚠ 差 ' + d2));
    L.push('  ▲ ② 是模 256 恒等式，tx370 虚高（发帧失败仍计数）时它照样为 0，');
    L.push('    所以「② ✓」只能证明没有帧被吞，不能证明每一帧都真的发出去了。');
    L.push('');

    // ★ u8 回绕反解：字面读数会严重误导。
    //   每个计数是独立 u8，各自回绕。真实值受两条整数恒等式约束：
    //     ckok_true = win_true + tx_true            （每帧必走其一，互斥且穷尽）
    //     rx_true   = gated_true + ckok_true + ckbad_true
    //   取「最小非负一致解」。实测样例：ckok 字面 7，真值 263；rx 字面 147，真值 403。
    var ckTrue = e.win + e.tx370;                    // 假定 win/tx 自身未回绕（最小解）
    var rxTrue = e.gated + ckTrue + e.ckBad;
    var ckWrap = Math.floor(ckTrue / 256);
    var rxWrap = Math.floor(rxTrue / 256);
    var ckConsistent = (ckTrue % 256) === e.ckOk;
    var rxConsistent = (rxTrue % 256) === e.rx370;
    if (ckWrap > 0 || rxWrap > 0) {
      L.push('── 计数回绕反解（u8 最小一致解）────────');
      L.push('ckok  真值 ≥ ' + ckTrue + '   （字面 ' + e.ckOk + ' = ' + ckTrue + ' mod 256，win+tx=' + ckTrue + '）' +
             (ckConsistent ? '   ✓' : '   ⚠ 与字面不符'));
      L.push('rx370 真值 ≥ ' + rxTrue + '   （字面 ' + e.rx370 + ' = ' + rxTrue + ' mod 256，gated+ckok=' + rxTrue + '）' +
             (rxConsistent ? '   ✓' : '   ⚠ 与字面不符'));
      var passRate = rxTrue > 0 ? Math.round(ckTrue * 100 / rxTrue) : 0;
      var secs = (e.tx370 / 100).toFixed(1);
      L.push('→ 门控通过率 ' + ckTrue + '/' + rxTrue + ' = ' + passRate + '%，不是字面的 ' +
             e.ckOk + '/' + e.rx370);
      L.push('→ 注入持续 ≈ ' + secs + ' s（@100 Hz），窗口外仅 ' +
             (ckTrue > 0 ? Math.round(e.win * 100 / ckTrue) : 0) + '%');
      L.push('  ▲ 所以「只注入了几帧 / 注入时间太短」这类假设可以直接排除。');
      L.push('');
    }

    var verdict, badge, badgeCls;
    if (e.kind === 'tsldiagRaw') {
      // ★ 这里绝不能落到下面的 A 类。magic 不认识 = 版本对不上，
      //   和「车上没 0x370」是两件完全不同的事，混在一起会把排查带偏。
      verdict = [
        '【版本不匹配】第 5 页 magic = 0x' + hx(e.raw[9]) + '，本前端不认识这一版。',
        '  → 三种可能，按原始字节排除：',
        '  → ① magic 是 0xD1 → 车上还是 tsldiag4，tsldiag5 没刷进去。',
        '  → ② 12 字节全 00    → 第 5 页从未被写入：PAGEROUTE 桩没生效，或没收到 0x370。',
        '  → ③ magic 是其它值  → 固件刷上了但 DIAGFILL5 没执行（RAM 残留值）。',
        '  → 把「原始页 12B」那一行发我，一眼定案。',
      ];
      badge = 'magic 未识别'; badgeCls = 'err';
    } else if (e.rx370 === 0) {
      verdict = [
        '【A 类】车上没有 0x370，或不在 CAN1 接的那条 CAN 上。',
        '  → 0x370 是 EPAS3S_sysStatus（100 Hz）；确认盒子接着车、且车上电。',
        '  → 拆机实测 CAN1 = X179 13/14 = Chassis CAN；0x370 滤波器只在 CAN1（bank12），',
        '    CAN2（9/10）无 bank 收不到帧。rx370=0 优先查 13/14 接线，不要去换 9/10。',
      ];
      badge = '收不到 0x370'; badgeCls = 'err';
    } else if (e.ckOk === 0 && e.ckBad > 0) {
      verdict = [
        '【B 类】收到 0x370，但收帧 checksum 一次都没通过。',
        '  → +0x73 这个常量对这台车不成立（应为 (ID>>8)+(ID&0xFF) = 0x03+0x70）。',
        '  → 需要抓一帧真 0x370 反推 checksum 常量。',
      ];
      badge = 'checksum 不符'; badgeCls = 'err';
    } else if (!e.bit7) {
      verdict = [
        '【C 类】checksum 对，但 bit7 开关没开。',
        '  → 页面「设备状态」里勾上「0x370 模拟力矩 AP 免打扰」，等 1 秒再刷新。',
      ];
      badge = '开关没开'; badgeCls = 'err';
    } else if (e.kind === 'tsldiag10') {
      // ════════════════════════════════════════════════════════════════
      // tsldiag10 专用判定：CAN 控制器自己的账本（ESR / MSR / TSR）
      // ════════════════════════════════════════════════════════════════
      // 为什么需要这一层：diag9 实测 txfail 全程 0（帧 100% 进了 mailbox），
      // 但纯注入期 Δwin 恒 0 —— 自帧仍未回环。txfail 是**软件层**判据
      // （TX 核心返回 4 = 三 mailbox 全忙），而「总线无 ACK」是**硬件层**错误，
      // 由 CAN_ESR.LEC / CAN_ESR.TEC / CAN_TSR.TERRn 记录，txfail 完全不计。
      var LEC_NAME = ['000 无错误', '001 Stuff Error', '010 Form Error',
                      '011 ACK Error（无节点应答）', '100 Bit recessive',
                      '101 Bit dominant', '110 CRC Error', '111 软件置位'];
      var vTry10 = e.tx370 + e.txfail;
      var vFail10 = vTry10 > 0 ? Math.round(e.txfail * 100 / vTry10) : 0;

      if (e.p5canValid === false) {
        // ★★ 第5页 CAN 字段作废（2026-12-07 18:30 反汇编确证）
        //   PROLOGUE @0x08016ACA `ldr r1,[r5]`：r5=CAN 基址 → [r5]=MCR(≈0x10000)，
        //   再 `ldr r3,[r1,#0x18]` 读 0x00010018（Flash 别名区末字）= 恒定常量。
        //   实测 diag12 46/46 条 lec=4 / tec=240 / inak=1 / boff=1 完全不变，
        //   而第6页两路直读全 0 —— 假 inak/boff 绝不能抢占判定。
        var q1 = e.can1 || {}, q2 = e.can2 || {};
        var qBad = (e.terr | 0) > 0
          || (q1.lec | 0) !== 0 || (q1.tec | 0) > 0 || !!q1.boff || !!q1.inak
          || (q2.lec | 0) !== 0 || (q2.tec | 0) > 0 || !!q2.boff || !!q2.inak;
        if (!qBad && e.txfail === 0) {
          verdict = [
            '【CAN 物理层干净 · 卡点在 DAS 消费侧】',
            '  → 第6页两路直读：CAN1/CAN2 ESR=0 / TEC=0 / MSR=0 / BTR=0x03（500 kbit/s）。',
            '  → TERR0 = ' + e.terr + '，txfail = ' + e.txfail + '（软件层 0 失败）。',
            '  → 帧确实发上总线并被 ACK —— 这是本版唯一可信的硬件判据。',
            '  → 第5页的 INAK/BOFF/LEC/TEC 是固件 bug 读到的 Flash 常量，已作废。',
            '  → 卡点收敛到两个机制性原因：',
            '    ① 并联补发：真帧 counter=n、注入帧 n+1、下一拍真帧 n+1 → 重复帧被 DAS 去重；',
            '    ② 4 相位表 2200/2230/1900/1866 均值 2049 = 0.00 Nm，25 Hz 抖动被低通滤除。',
          ];
          badge = 'CAN 正常·查 DAS'; badgeCls = 'warn';
        } else {
          verdict = [
            '【硬件层有错】TERR0=' + e.terr + '，第6页 CAN1 LEC=' + (q1.lec | 0) +
              ' TEC=' + (q1.tec | 0) + ' BOFF=' + (q1.boff ? 1 : 0) +
              ' INAK=' + (q1.inak ? 1 : 0) + '，CAN2 同项 ' + (q2.lec | 0) + '/' + (q2.tec | 0),
            '  → 看哪一路异常，先修那一路接线 / 终端电阻 / 波特率。',
          ];
          badge = '物理层错误'; badgeCls = 'err';
        }
      } else if (e.inak || e.slak) {
        verdict = [
          '【控制器不在正常工作模式】' +
            (e.inak ? 'INAK=1 初始化模式 ' : '') + (e.slak ? 'SLAK=1 睡眠模式' : ''),
          '  → CAN_MSR 显示控制器卡在' + (e.inak ? '初始化' : '睡眠') + '模式，**一个字节都发不出去**。',
          '  → 但 mailbox 写入照样返回成功（tx370 照涨）—— 这会完美伪装成',
          '    「注入正常但车机没反应」，正是 diag9 观察到的现象。',
          '  → 根因在 CAN 初始化序列：HAL_CAN_Start 没跑完 / 被别处重新置位了 INAK。',
          '  → 查 0x40006800+0x04（CAN_MSR）与启动流程，不要再改注入逻辑。',
        ];
        badge = '控制器未启动'; badgeCls = 'err';
      } else if (e.boff) {
        verdict = [
          '【总线关闭 Bus-Off】CAN_ESR.BOFF = 1，TEC = ' + e.tec + '。',
          '  → 发送错误计数器超过 255，控制器已自动脱离总线，**完全停止收发**。',
          '  → 必须先解决物理层（波特率 / 终端电阻 / 接线），固件无法自救。',
          '  → 这解释了为什么「注入正常」而车机毫无反应。',
        ];
        badge = 'Bus-Off'; badgeCls = 'err';
      } else if (e.lec === 3 && (e.terr > 0 || e.tec > 0)) {
        verdict = [
          '★★【确诊：总线无 ACK，帧从未出现在总线上】',
          '  → CAN_ESR.LEC = 3（ACK Error）：没有任何节点应答我们发的帧。',
          '  → CAN_ESR.TEC = ' + e.tec + '（发送错误计数器），CAN_TSR.TERR0 累计 ' + e.terr + ' 次。',
          '  → CAN 协议规定：ACK 阶段无人应答时发送方**不重传、直接放弃**。',
          '    所以 tx370 早已 +1（mailbox 收下了），txfail = ' + e.txfail +
            ' 也为 0（软件层正常）——',
          '    两个计数器都「看起来正常」，但帧根本没上总线。',
          '  → 这就是「注入正常但车机仍提示请轻扭方向盘」的完整因果链。',
          '  → 排查方向（全部是硬件/拓扑，不再是固件逻辑）：',
          '  → ① 盒子发送引脚没接到 CANH/CANL（收发器 TX 通道未使能）',
          '  → ② 波特率与该段总线不匹配（发出去的帧没人能解析 → 无 ACK）',
          '  → ③ 该段总线上没有其它活跃节点（AP 关闭时 DAS 可能不发帧，但 EPAS 应始终在线）',
          '  → ④ 终端电阻缺失导致信号幅值不足',
          '  → 验证方法：用示波器/逻辑分析仪在盒子 TX 引脚上看是否有 0x370 波形；',
          '    或让盒子发一帧非 0x370 的 ID，看同样是否无 ACK。',
        ];
        badge = '确诊总线无 ACK'; badgeCls = 'err';
      } else if (e.terr > 0 || e.tec > 0) {
        verdict = [
          '【发送有硬件错误】CAN_TSR.TERR0 累计 ' + e.terr + ' 次，TEC = ' + e.tec + '。',
          '  → CAN_ESR.LEC = ' + (LEC_NAME[e.lec] || e.lec) + '。',
          '  → 帧在物理层遇到了错误（' + (LEC_NAME[e.lec] || '未知') + '），但不是 ACK 缺失。',
          '  → 发送失败率（软件层）' + vFail10 + '%，自帧回环 win/tx = ' +
            (e.tx370 > 0 ? Math.round(e.win * 100 / e.tx370) : 0) + '%。',
          '  → ' + (e.ewgf ? 'EWGF=1 已进入错误警告区。' : '') +
            (e.epvf ? 'EPVF=1 已进入错误被动区。' : ''),
          '  → 按 LEC 取值分别查：Stuff/Form 是位时序问题（波特率/采样点），',
          '    CRC 是干扰，Bit dominant/recessive 是总线电平或短路。',
        ];
        badge = '物理层错误'; badgeCls = 'err';
      } else if (e.lec !== 0) {
        verdict = [
          '【曾发生过错误但已恢复】CAN_ESR.LEC = ' + (LEC_NAME[e.lec] || e.lec) + '。',
          '  → LEC 记录的是**最后一次**错误，不是当前状态；TERR0 = ' + e.terr +
            '，TEC = ' + e.tec + '。',
          '  → 硬件确认帧成功发到总线并被 ACK，但自帧回环 win/tx = ' +
            (e.tx370 > 0 ? Math.round(e.win * 100 / e.tx370) : 0) + '%。',
          '  → 若 win ≈ 0 且 txfail = 0：说明本机 RX 滤波器不接收自己发的帧',
          '    （CAN 控制器默认行为，除非开 LBKM 环回）→ 「win ≈ 0」不能再当故障证据。',
          '  → 故障转移到 DAS 侧：4 相位表平均 2050 = 0.00 Nm，100 Hz 下 25 Hz 抖动，',
          '    任何 ≥40 ms 滑动平均都得到 0 Nm —— 帧上了总线也等于没注入。',
          '  → 下一版可试：改 2 相位单向偏置（均值 ≠ 0 Nm），或提高单帧幅度。',
        ];
        badge = '硬件正常·DAS 侧'; badgeCls = 'warn';
      } else {
        verdict = [
          '【CAN 控制器全程无错误】LEC=0 / TEC=' + e.tec + ' / TERR0=' + e.terr +
            ' / INAK=' + e.inak + ' / SLAK=' + e.slak + '。',
          '  → 硬件账本完全干净：每一帧都成功发到总线并被 ACK。',
          '  → 发送失败率（软件层）' + vFail10 + '%，自帧回环 win/tx = ' +
            (e.tx370 > 0 ? Math.round(e.win * 100 / e.tx370) : 0) + '%。',
          '  → 若 win ≈ 0：这是 CAN 控制器不收自发帧的**正常行为**（非故障），',
          '    「自帧回环」判据在此失效 —— 诊断应转向 DAS 侧。',
          '  → DAS 侧嫌疑：4 相位表 2200/2230/1900/1870 算术平均 = 2050 = 0.00 Nm，',
          '    100 Hz 下 4 帧一周期 = 25 Hz 抖动，任何 ≥40 ms 滑动平均都得到 0 Nm。',
          '  → 下一版可试：改 2 相位单向偏置（均值 ≠ 0 Nm），或提高单帧幅度。',
        ];
        badge = 'CAN 正常·查 DAS'; badgeCls = 'warn';
      }
    } else if (e.kind === 'tsldiag9') {
      // ════════════════════════════════════════════════════════════════
      // tsldiag9 专用判定：txfail 率 + 自帧回环，两条硬指标定死故障层
      // ════════════════════════════════════════════════════════════════
      var vTry = e.tx370 + e.txfail;
      var vFail = vTry > 0 ? Math.round(e.txfail * 100 / vTry) : 0;
      var vLoop = e.tx370 > 0 ? Math.round(e.win * 100 / e.tx370) : 0;

      if (vTry === 0) {
        verdict = [
          '【从未尝试注入】tx370 + txfail = 0，一次 TX 都没调过。',
          '  → 门控没过，或原扭矩全在窗口外。',
          '  → b8max = ' + e.apB8 + (e.apB8 >= 3 && e.apB8 <= 6
            ? '（接管过，但注入仍为 0 → 查 win / ckok）'
            : '（本次上电从未进 {3,4,5,6} → 开 AP 再读）'),
          '  → win = ' + e.win + '（窗口外拒绝数）、ckok = ' + e.ckOk + '、gated = ' + e.gated,
        ];
        badge = '从未注入'; badgeCls = 'err';
      } else if (vFail >= 90) {
        verdict = [
          '【TX 通路死】发送失败率 ' + vFail + '%（txfail ' + e.txfail + ' / 尝试 ' + vTry + '）。',
          '  → TX 核心 0x08010BD2 每次都返回 4 = 三个 mailbox 长期全忙，帧**从未进硬件**。',
          '  → 这直接解释了「注入正常但车机仍提示」：DAS 根本没收到我们的帧。',
          '  → 三个方向：',
          '  → ① 总线上没有其它节点给 ACK —— CAN 无 ACK 时控制器不重传，帧直接丢弃',
          '  → ② 该 CAN 控制器的 TX 引脚复用没配到实际针脚 / 收发器 TX 通道没使能',
          '  → ③ 三个 mailbox 被别处长期占着（查 0x3FD 等其它发送通路是否也在打 0x370 所在总线）',
          '  → 拿这行读数去查硬件：' + vFail + '% 失败率不可能是软件逻辑问题。',
        ];
        badge = 'TX 通路死'; badgeCls = 'err';
      } else if (vFail >= 20) {
        verdict = [
          '【TX 拥塞】发送失败率 ' + vFail + '%（txfail ' + e.txfail + ' / 尝试 ' + vTry + '）。',
          '  → 100 Hz 注入节奏下 mailbox 偶发不够用，属于临界。',
          '  → 失败的那部分帧确实没上总线，DAS 收到的是「部分注入」的抖动。',
          '  → 可考虑降注入频率，或把 4 相位改成 2 相位减少 mailbox 占用。',
          '  → 自帧回环 ' + vLoop + '%（win ' + e.win + ' / tx370 ' + e.tx370 + '）。',
        ];
        badge = 'TX 拥塞'; badgeCls = 'warn';
      } else if (vLoop < 5) {
        verdict = [
          '【帧进了硬件但没收回】发送失败率仅 ' + vFail + '%，但自帧回环 ' + vLoop + '%。',
          '  → tx370 = ' + e.tx370 + ' 帧确实进了 mailbox，txfail 只有 ' + e.txfail + '。',
          '  → 但 win = ' + e.win + '，注入值全在窗口外、回到窗口门控必然被拒，',
          '    却没有计数 —— 说明**盒子自己没把这些帧收回来**。',
          '  → 盒子是并联挂在总线上（不是 MITM 串接），自己发的帧应该能收回。',
          '  → 收不回只有三种可能：',
          '  → ① 总线无 ACK：控制器发完直接放弃，帧没真正出现在总线上（txfail 不计这种情况）',
          '  → ② 收发器 TX 通道没使能 / TX 引脚没接到 CANH/CANL',
          '  → ③ 该 CAN 控制器的接收滤波器把「自己发的帧」滤掉了（CAN2 若配了自帧屏蔽）',
          '  → 换一帧别的 ID 做对照：让盒子发一帧非 0x370 的帧，看能否收回。',
        ];
        badge = '帧未回到总线'; badgeCls = 'err';
      } else {
        verdict = [
          '【注入真的上总线了】发送失败率 ' + vFail + '%，自帧回环 ' + vLoop + '%。',
          '  → tx370 = ' + e.tx370 + ' 帧进了硬件，win = ' + e.win + ' 帧被本机收回。',
          '  → 「帧没上总线」这条链排除，回到 DAS 侧假设：',
          '  → eacStatus = 0x' + hx(eacStatus) + (eacStatus === 0x40
            ? ' ✓ AP 主动控制态' : ' ✗ 不是 0x40 —— EPAS 不认这次注入'),
          '  → 原帧 handsOnLevel = ' + holLevel + '，我们发 0x' +
            hx((e.oriP4 & 0x3F) | 0x40) + '（level 1）',
          '  → 4 相位表 2200/2230/1900/1870 的**算术平均 = 2050 = 0.00 Nm**，',
          '    100 Hz 下 4 帧一个周期 = 25 Hz 抖动 —— 任何 ≥40 ms 的滑动平均都得到 0 Nm。',
          '    若 DAS 对扭矩做低通，帧上了总线也等于没注入。这是 TSL9 原表的设计，',
          '    但它是为 MITM 串接做的；并联拓扑下原帧照常到达 DAS，抖动会被原帧淹没。',
          '  → 下一版可试：改 2 相位单向偏置（均值 ≠ 0 Nm），或提高单帧幅度。',
        ];
        badge = '注入已上总线'; badgeCls = 'warn';
      }
    } else if (e.tx370 > 0) {
      // ★ tx370>0 必须优先于门控判定：b4/b8 是「刷新那一刻」的实时值，
      //   不是这 N 次注入时的值。注入过就说明当时门控是过的。
      verdict = [
        '【注入正常】rx370=' + e.rx370 + ' / tx370=' + e.tx370 +
          '，checksum 全对（ckbad ' + e.ckBad + '），窗口外 ' + e.win + '。',
        '  → 计数是 u8 累计（模 256），tx 大于 rx 只是回绕；真值见上面「回绕反解」。',
        '  → 固件侧注入链路已完全打通：截获→校验→窗口→改写→发回，全部命中。',
        '  → tx370 是「尝试」口径，h370 不检查 TX 返回值，无空闲 mailbox 时也计数。',
      ];
      if (!e.apB4) {
        verdict.push('  → 当前 b4=0，说明刷新时 AP 已退出 —— 这是快照时序，不是故障。');
      } else if (e.b8Packed === false) {
        verdict.push('  → b8 未被打包上报（固件只发 bit7/b4），恒显示 0，不能据此判门控。');
      } else if (e.apB8 < 3 || e.apB8 > 6) {
        verdict.push('  → 当前 b4=' + e.apB4 + ' / b8=' + e.apB8 +
          '，说明刷新时 AP 已退出 —— 这是快照时序，不是故障。');
      }
      if (e.gated > 0) {
        verdict.push('  → 另有 ' + e.gated + ' 帧在门控被拒（AP 未接管期，正常）。');
      }
      badge = '注入正常'; badgeCls = 'ok';

      if (e.kind === 'tsldiag5') {
        // 用「原帧真值」直接判两条假设，不再需要 SWD
        if (eacStatus !== 0x40) {
          verdict.push('  ★★ eacStatus = 0x' + hx(eacStatus) + ' ≠ 0x40 —— 车机仍提示的原因在这里。');
          verdict.push('     EPAS 自报「未进入 AP 主动控制态」，我们却塞进 1.8 Nm 手扶扭矩；');
          verdict.push('     DAS 交叉校验判为语义矛盾 → 丢弃改写帧 → 采信原扭矩(≈0) → 判「手没扶」。');
          verdict.push('     → 修法：加第 4 道门控 eacStatus==0x40（TSL9 的 0x0207E seqz 做法）。');
          badge = 'eacStatus 不符'; badgeCls = 'err';
        } else if (holLevel >= 2) {
          verdict.push('  ★★ eacStatus = 0x40 ✓，但原帧 handsOnLevel = ' + holLevel + '（bit7:6 = ' +
            holLevel + '，满级 3）。');
          verdict.push('     h370 的 `and r0,#0x3f` 无条件清掉 bit7，我们发出去的是 level 1，');
          verdict.push('     等于把「已扶」主动降成「轻扶」—— 这是我们自己造成的语义降级。');
          verdict.push('     → 修法：payload[4] 去掉 and #0x3f，直接 |0xC0 置满级。');
          badge = 'handsOnLevel 被降级'; badgeCls = 'err';
        } else if (holLevel === 1) {
          verdict.push('  ★ eacStatus = 0x40 ✓，原帧 handsOnLevel = 1，我们发的也是 1 —— 编码一致。');
          verdict.push('     → 两个假设都被排除，问题在别处：DAS 大概还看 0x399 DAS_status / 0x3FD。');
          badge = '假设已排除'; badgeCls = 'warn';
        } else {
          verdict.push('  ★ eacStatus = 0x40 ✓，原帧 handsOnLevel = 0（此刻没人扶，所以看不出阈值）。');
          verdict.push('     → 要做一次对照实验：手扶住方向盘时刷新，看 payload[4] bit7:6 变成几。');
          verdict.push('     → 若真手扶时是 3（0xC0），说明阈值 ≥2，我们发的 level 1 不够。');
          badge = '待对照实验'; badgeCls = 'warn';
        }
      } else {
        verdict.push('  → 若车机仍弹「请轻扭方向盘」，问题不在注入，而在 DAS 是否采纳：');
        verdict.push('  → ① payload[4] bit6（handsOn）语义假设可能有误');
        verdict.push('  → ② DAS 还看其它帧（0x399 DAS_status / 0x3FD）需同步');
        verdict.push('  → ③ 刷 tsldiag8 固件，原帧 payload 直接显示在面板上，不用 SWD');
      }
    } else if (!e.apB4 || (e.b8Packed !== false && (e.apB8 < 3 || e.apB8 > 6))) {
      verdict = [
        '【D 类】开关开了，但 AP 状态门控没过，所以从未注入。',
        '  → ② b4 = ' + e.apB4 + '（0 表示 AP 没接管 → 要先开 AP）',
      ];
      if (e.b8Packed === false) {
        verdict.push('  → ③ b8 未被打包（恒 0），本次判据只看 b4；门控三道是否全过看 tx370 是否在涨。');
      } else {
        verdict.push('  → ③ b8 = ' + e.apB8 + '（要在 {3,4,5,6}）');
      }
      verdict.push('  → 开着 AP 再刷新一次看这两个值。');
      badge = '门控没过'; badgeCls = 'err';
    } else if (e.tx370 === 0 && e.win >= e.ckOk) {
      verdict = [
        '【E 类】门控全过，但方向盘一直受力，原扭矩进不了 ±0.89 Nm 窗口。',
        '  → TSL9 的设计是「只在方向盘几乎不受力时才注入」，避免干扰真实驾驶。',
        '  → 这台车的 EPAS 在 AP 接管时仍报较大扭矩，窗口判定挡住了一切注入。',
        '  → 需要放宽窗口（把 ±0.89 Nm 改成 ±2.0 Nm 之类）。',
      ];
      badge = '窗口进不去'; badgeCls = 'err';
    } else if (e.tx370 > 0) {
      verdict = [
        '【注入正常】rx370 / tx370 都在涨，checksum 也对。',
        '  → 固件侧没问题。若车机仍弹「请轻扭方向盘」，说明：',
        '  → ① payload[4] |= 0x40 的 handsOn bit6 语义假设有误',
        '  → ② DAS 不只看扭矩（还看 handsOnLevel / 其它帧）',
        '  → ③ 这台车固件版本的手扶检测阈值与假设不同',
      ];
      badge = '注入正常'; badgeCls = 'ok';
    } else {
      verdict = [
        '【待观察】收到帧且 checksum 通过，但 tx370 还是 0。',
        '  → 开着 AP 再刷新一次（门控快照是上一帧到达时的值）。',
      ];
      badge = '待观察'; badgeCls = 'warn';
    }
    L.push('━━ 判定 ━━━━━━━━━━━━━━━━━━━━━━━━');
    verdict.forEach(function (v) { L.push(v); });

    box.textContent = L.join('\n');
    setBadge('epasBadge', badge, badgeCls);
  }

  function onDisconnect() {
    if (!S.sess) return;
    stopDiagPoll();                    // ★ 断开就停轮询，别对着空 session 空转
    S.sess.disconnect();
    S.sess = null; S.connected = false;
    S.auth = { authCap: false, licensed: false, supported: false, busy: false, error: '', errorCode: '', uidHex: '' };
    setBadge('bleBadge', '未连接', '');
    log('已主动断开', 'warn');
    $('verText') && ($('verText').textContent = '—');
    $('verBadge') && setBadge('verBadge', '—', '');
    renderSwitches(null, {});
    renderButtons();
  }

  // ── 读设备状态 ───────────────────────────────────────────────────────
  function refreshAll() {
    if (!S.sess) return Promise.resolve();
    $('devPanel').classList.remove('hidden');
    return OTA.readVersion(S.sess).then(function (v) {
      if (v.ok) {
        $('verText').textContent = v.text || '(空)';
        var kind = v.isVr4 ? 'ok' : 'warn';
        var tag = v.isVr4 ? '改造版 R4' : (v.isXd ? 'XD 串' : '官方/未知');
        setBadge('verBadge', tag, kind);
        log('MCU 版本：' + v.text);
      } else {
        $('verText').textContent = '读取失败';
        setBadge('verBadge', '失败', 'err');
        log('读版本失败：' + v.error, 'warn');
      }
    }).then(function () {
      return OTA.readSwitches(S.sess, function () {}, S.fwItem && S.fwItem.id || '');
    }).then(function (r) {
      if (r.ok) {
        setBadge('swBadge', r.mode === 'covert' ? 'v5 隐道' : 'legacy', 'ok');
        S.auth.authCap = !!r.authCap;
        S.auth.licensed = !!r.licensed;
        S.auth.supported = true;
        renderSwitches(r.flags, r);
        log('读开关成功（' + r.mode + '）flags=0x' + r.flags.toString(16), 'ok');
        renderEpas(r.status && r.status.epas);
        // authCap 为真但未授权 → 自动跑一次静默激活（只在配置了激活服务时才有意义）
        if (S.auth.authCap && !S.auth.licensed) {
          return silentSyncDevice();
        }
      } else {
        setBadge('swBadge', '读取失败', 'err');
        log('读开关失败：' + JSON.stringify(r.reasons), 'warn');
        $('swWrap').innerHTML = '<p class="hint warn" style="margin:6px 0">读取开关失败：' + escapeHtml(JSON.stringify(r.reasons)) +
          '<br>可能这版固件不支持网页读写开关，或连接不稳定。可点「刷新状态」重试。</p>';
      }
    }).catch(function (e) {
      log('刷新状态出错：' + e.message, 'err');
    });
  }

  // ── 授权/激活 ────────────────────────────────────────────────────────
  // 盒子报了 authCap（支持授权握手）但还没 licensed 时：读 UID → 换签名 → 写回。
  // 没配置 ACTIVATION 时不上报致命错误，只把状态标成「需要激活」，开关保持只读。
  function silentSyncDevice() {
    if (!S.sess || !S.auth.authCap || S.auth.licensed || S.auth.busy) return Promise.resolve(false);
    S.auth.busy = true; S.auth.error = ''; S.auth.errorCode = '';
    renderSwitches(S.lastFlags, S.lastSwRes);
    return OTA.activateDevice(S.sess, {
      activateUrl: ACTIVATION.activateUrl,
      creds: ACTIVATION.creds,
      settings: (S.lastSwRes && S.lastSwRes.settings) || {},
    }, function (ev) {
      if (ev.type === 'uid') { S.auth.uidHex = ev.uidHex; log('芯片 UID：' + ev.uidHex); }
      else if (ev.type === 'activation-needed') { log('此盒子需要在线激活（UID=' + ev.uidHex + '），但本部署未配置激活服务', 'warn'); }
      else if (ev.type === 'activation-failed') { log('激活失败：' + ev.reason, 'err'); }
      else if (ev.type === 'licensed') { log('激活成功，盒子已授权', 'ok'); }
    }).then(function (res) {
      S.auth.licensed = true;
      S.auth.busy = false;
      renderSwitches(S.lastFlags, S.lastSwRes);
      return OTA.readSwitches(S.sess, function () {}, S.fwItem && S.fwItem.id || '').then(function (r2) {
        if (r2.ok) { S.lastFlags = r2.flags; S.lastSwRes = r2; renderSwitches(r2.flags, r2); }
        return true;
      });
    }).catch(function (e) {
      S.auth.busy = false;
      S.auth.error = e.message || String(e);
      S.auth.errorCode = e.code || '';
      renderSwitches(S.lastFlags, S.lastSwRes);
      return false;
    });
  }

  var SW_DEFS = [
    { key: 'AP_293', label: '0x293 全程 AP', desc: '自动变道 / AP 注入' },
    { key: 'TLSSC_3FD', label: '0x3FD 红绿灯启停', desc: '交通灯识别启停' },
    // 绿灯续行：两个位配合，各自独立可勾。
    //   GOG(bit3) 反向位——固件 tst.w r3,#8 → eq 走 0x3F/0xBF，清 0 才是"开"
    //   GOG_GATE(bit4) 闸门使能——0x080179C0 全固件唯一一处读，不开则永不起步
    // 两个都开才会生效。bit4 没开时绿灯续行等于白开，UI 上给出提示。
    { key: 'GOG', label: '🚦 绿灯续行', desc: '红灯停稳后绿灯亮自动起步（需 gog 补丁固件；还须开下面的闸门使能）', inv: true, needs: 'GOG_GATE' },
    { key: 'GOG_GATE', label: '↳ 绿灯续行使能', desc: '固件闸门位，绿灯催起步的前置条件；不开则绿灯永不催' },
    { key: 'DND', label: '0x3C2 免打扰', desc: '方向盘滚轮抑制' },
    // bit5 是 EAP 实验版的总闸：控制 0x331（DAS_autopilotConfig）的界面层级注入。
    // ★ 0x331 是「开 EAP 界面」的帧，不是力矩帧。实测确认：改 0x331 只会让
    //   EAP 界面失效，与手扶检测无关。手扶力矩走 0x370（EPAS3S_sysStatus），
    //   由下面的「0x370 模拟力矩 AP 免打扰」(bit7) 独立控制，与本项互不联动。
    { key: 'EAP', label: 'EAP 界面层级注入', desc: 'EAP 实验版总闸：改写 0x331（DAS_autopilotConfig）的界面层级，并带自动泊车。★ 注意：0x331 管的是 EAP 界面，不是力矩 —— 手扶免打扰是下面独立的「0x370 模拟力矩 AP 免打扰」开关' },
    { key: 'SUMMON', label: '召唤解锁', desc: '仅 EAP 实验版固件有效：0x3FD mux1 清 b19（需同时开 EAP）' },
    // bit7 = 0x370 模拟力矩 AP 免打扰。仅 _0370dnd 固件有（三处掩码已放到 0xff）。
    // 做法：收到 0x370（EPAS3S_sysStatus，100 Hz，8 字节）后，只改写
    //   torsionBarTorque（payload[2] bit3:0 : payload[3]，0.01 Nm/LSB，偏移 -20.5），
    //   改成以 ~0 Nm 为中心的伪随机游走（xorshift32 + 均值回归 + 钳位 [-3.50,+4.10] Nm），
    //   counter+1、checksum 重算，整帧 19 字节从同一路 CAN 立刻发回，靠「后到覆盖」生效。
    // ★ handsOnLevel 一个 bit 都不翻转 —— 翻转 + 恒定力矩会被 2026.14.x preflight 识别。
    // 只在 AP 接管（ctx+0xb4≠0 且 DAS 状态∈{3,4,5,6}）时注入；手动驾驶与
    // WARN/FAULT 状态一律不动。不会让方向盘自己转 —— 骗的是手扶检测，不是转向执行器。
    { key: 'TORQUE_DND', label: '0x370 模拟力矩 AP 免打扰', desc: '改写 0x370（EPAS3S_sysStatus）的 torsionBarTorque 为 ~0 Nm 随机游走，让 AP 不弹「请扶方向盘」。仅 AP 接管时注入，手动驾驶不动；不干预转向执行器，方向盘不会自己转。需 _0370dnd 固件' },
    // bit7 在 _hvac 固件里的另一种含义：蒸发箱烘干（Afterblow）
    //   开 = 0x2F3 的 payload[6] bit6（UI_evapDryingSelectiveEnable，DBC bit54）置 1
    //   关 = 原样透传，恢复车机自己的值
    { key: 'HVAC_DRY', label: '💨 蒸发箱烘干', desc: '让停车后鼓风机再转 5–10 分钟把空调蒸发箱吹干（原厂 Afterblow，后来被 OTA 取消）。做法：把 0x2F3（UI_hvacRequest）的 bit54 置 1。车机屏幕上不会有开关，判据是锁车后风机是否继续转。需 _hvac 固件' },
  ];

  // ── 1.1.49（261105）官方固件：专属高级开关 ──────────────────────────────
  // 与自定义固件的差异：
  //   · flags 位语义从 bit4 起不同：bit4=高速自动暂停、bit5/6=331 通路、bit7=无拨杆(AB_STALKLESS)
  //   · 自动打灯确认变道 / 解锁不限距离召唤 不在 flags，而在 0x82/0x01 第二字节 extFlags
  // 所以绝不能复用上面的 SW_DEFS；只在选中官方 1.1.49 固件（含解锁版）时显示。
  function is1149Fw(fwId) {
    var id = fwId || '';
    // 只认 261105 版（含官方 stock 与解锁版）；老 12-01 的 *_unlocked 不含 261105，排除
    return /261105/.test(id);
  }
  // 基础位（写进 flags 字节）
  var SW_DEFS_1149 = [
    { bit: 0x01, label: '0x293 全程 AP / 自动变道', desc: 'AP 注入 / 自动变道' },
    { bit: 0x02, label: '0x3FD 红绿灯启停', desc: '交通灯识别启停' },
    { bit: 0x04, label: 'DND 免打扰', desc: '方向盘滚轮抑制' },
    { bit: 0x08, label: '🚦 绿灯续行', inv: true, desc: '反向位：清 0 才是开' },
    { bit: 0x10, label: '高速自动暂停', desc: '高速工况自动暂停注入' },
    { bit: X.SW_FLAG_AB_STALKLESS, label: '转向灯：无拨杆', desc: '转向灯拨杆类型子项（勾=无拨杆）' },
  ];
  // 扩展位（写进 extFlags 第二字节）
  var SW_EXT_DEFS_1149 = [
    { ext: X.SW_EXT.AUTO_BLINKER, label: '自动打灯确认变道（实验性）', desc: '打灯后自动确认变道；车机里「自定义辅助导航驾驶 → 变道确认」需设为「是」' },
    { ext: X.SW_EXT.SUMMON_RANGE, label: '解锁不限距离召唤（实验性）', desc: '解除召唤距离限制' },
  ];

  function renderSwitches1149(flags, res) {
    S.lastFlags = flags; S.lastSwRes = res || {};
    var wrap = $('swWrap');
    var authLocked = !!(S.auth.authCap && !S.auth.licensed);
    renderAuthBanner();
    // ext 状态：优先用设备 reserved 回读，其次沿用本地意图
    var st = (res && res.status) || {};
    var ext = (typeof S.swExt1149 === 'number') ? S.swExt1149
      : ((st.extAblinkerOn ? X.SW_EXT.AUTO_BLINKER : 0) | (st.extSummonRangeOn ? X.SW_EXT.SUMMON_RANGE : 0));
    if (typeof S.swExt1149 !== 'number') S.swExt1149 = ext;
    wrap.innerHTML = '';
    function collect() {
      var boxes = wrap.querySelectorAll('input[data-flag]');
      var visibleMask = 0;
      boxes.forEach(function (x) { visibleMask |= parseInt(x.dataset.flag, 10); });
      var next = ((flags & 0xFF) & ~visibleMask) & 0xFF;
      boxes.forEach(function (x) {
        var f = parseInt(x.dataset.flag, 10);
        if (x.dataset.inv === '1') { if (!x.checked) next |= f; }
        else { if (x.checked) next |= f; }
      });
      var eb = wrap.querySelectorAll('input[data-ext]');
      var ne = 0;
      eb.forEach(function (x) { if (x.checked) ne |= parseInt(x.dataset.ext, 10); });
      return { flags: next & 0xFF, ext: ne & 0xFF };
    }
    function addRow(def, isExt, on) {
      var row = document.createElement('label');
      row.className = 'swrow' + (on ? ' on' : '') + (authLocked ? ' locked' : '');
      var cb = document.createElement('input');
      cb.type = 'checkbox'; cb.checked = on; cb.disabled = authLocked;
      if (isExt) cb.dataset.ext = String(def.ext); else cb.dataset.flag = String(def.bit);
      if (def.inv) cb.dataset.inv = '1';
      cb.addEventListener('change', function () {
        if (authLocked) return;
        var c = collect();
        applySwitches1149(c.flags, c.ext, res);
      });
      var txt = document.createElement('span');
      txt.innerHTML = '<b>' + escapeHtml(def.label) + '</b>' + (def.desc ? '<i>' + escapeHtml(def.desc) + '</i>' : '');
      row.appendChild(cb); row.appendChild(txt); wrap.appendChild(row);
    }
    var h1 = document.createElement('p'); h1.className = 'hint'; h1.style.margin = '8px 0 2px';
    h1.textContent = '基础开关（flags）'; wrap.appendChild(h1);
    SW_DEFS_1149.forEach(function (d) {
      var raw = !!(flags & d.bit); var on = d.inv ? !raw : raw;
      addRow(d, false, on);
    });
    var h2 = document.createElement('p'); h2.className = 'hint'; h2.style.margin = '10px 0 2px';
    h2.textContent = '高级开关（extFlags 第二字节 · 实验性）'; wrap.appendChild(h2);
    SW_EXT_DEFS_1149.forEach(function (d) { addRow(d, true, !!(ext & d.ext)); });
    var note = document.createElement('p'); note.className = 'hint'; note.style.margin = '8px 0 0';
    note.innerHTML = '红绿灯防封恢复 / 上电免重启补发：随固件 0x331 注入引擎常开（无独立开关位）。';
    wrap.appendChild(note);
  }

  function applySwitches1149(flags, ext, res) {
    if (!S.sess) return;
    S.swWant = flags; S.swExt1149 = ext;
    var mode = 'legacy'; // 1.1.49 官方走 0x82/0x01（covert 无法携带 extFlags）
    log('写入 1.1.49 开关 flags=0x' + flags.toString(16) + ' ext=0x' + ext.toString(16));
    swChain = swChain.then(function () {
      return new Promise(function (r) { setTimeout(r, 150); });
    }).then(function () {
      if (!S.sess) return;
      var want = (typeof S.swWant === 'number') ? S.swWant : flags;
      var wantExt = (typeof S.swExt1149 === 'number') ? S.swExt1149 : ext;
      var settings = res && res.settings;
      return OTA.writeSwitches(S.sess, want, mode, settings, wantExt).then(function () {
        return new Promise(function (r) { setTimeout(r, 400); });
      }).then(function () {
        return OTA.readSwitches(S.sess, function () {}, S.fwItem && S.fwItem.id || '');
      }).then(function (r2) {
        if (!r2.ok) { log('写入后回读失败', 'warn'); return; }
        if (r2.flags === want) { renderSwitches(r2.flags, r2); log('回读一致 ✓ flags=0x' + r2.flags.toString(16), 'ok'); }
        else if (S.swWant !== want) { /* 排队期间又改动，下一环继续 */ }
        else { renderSwitches(r2.flags, r2); log('回读不一致 ✗ 期望 0x' + want.toString(16) + ' 实际 0x' + r2.flags.toString(16), 'err'); }
      });
    }).catch(function (e) { log('写开关出错：' + e.message, 'err'); });
  }

  // bit5 在 EAP 实验版与自动泊车版里含义不同，只显示与当前固件相关的那一个。
  //
  // 判定不能只认结尾的 _eap：实际固件 id 有多种后缀组合
  //   _eap / _eap_nolog / _eap331 / _eap331_nolog
  // 老写法 /_eap$/ 对带 nolog 或 331 的一律不匹配，结果是
  // 「固件里 0x331 通路明明在、页面却不显示总闸」，开关永远打不开。
  // 固件侧证据：0x08018AE2 的 tst.w r2,#0x20 就是 bit5，
  // 为 0 时 0x331 收改发整段跳过（beq 0x8018b38 直接 return）。
  // 因此改成「id 里出现过 _eap 就算 EAP 固件」，_autopark 不含该子串，不会误判。
  //
  // ★ 2026-12-10 补充：为绕过后台 safeFwName 的 64 字符限制，固件改用短名
  //   mcu_1.1.49_dms_logfield / mcu_1.1.49_diag331_off —— 两者都基于 eap331 基线，
  //   0x331 与 0x3FD 的 bit5 通路都在（diag331_off 只关了 0x331 改写，0x3FD 界面层级仍在），
  //   但 id 里丢了 _eap 子串，EAP / SUMMON 开关被 visibleSwDefs() 静默过滤掉了。
  //   显式纳入这两个短名家族，恢复开关显示。dialcompat / A1_stock 老固件仍不显示。
  function isEapFw(fwId) {
    var id = fwId || '';
    // ★ 2026-12-11：三合一 all1（log 基线 + 召唤 + 关摄像头 + 烘干）走同一套 EAP/召唤开关
    return /_eap/.test(id) || /_dms_(logfield|dnd)$/.test(id) || /_diag331/.test(id)
      || /_hvac/.test(id) || /_all[0-9]/.test(id);
  }
  function isAutoparkFw(fwId) { return /_autopark/.test(fwId || ''); }
  // _0370* 家族固件：三处 flags 掩码 0x7f→0xff，bit7 可落 NVM；h370（0x08018C1E）
  // 独立于 h331，不动 EAP 那一路。
  //
  // ★ 判定必须认整个家族，不能只认 _0370dnd：
  //     _0370dnd  = 盲发伪造帧（第一版，实车不生效）
  //     _0370tsl  = 按 TSL9 逆向重写：截获原帧原地改写 + 原帧 checksum 校验
  //                 + 4 相位查表 + 原扭矩 ±0.89 Nm 窗口 + payload[4]|=0x40（推荐）
  //     _0370diag = 在 tsl 基础上加 BLE 可见诊断页（状态页第 5 页）
  //   老写法 /_0370dnd/ 只匹配第一版，tsl/diag 刷进去后页面直接不显示开关 ——
  //   与 isEapFw 当年 /_eap$/ 踩的是同一个坑（后缀一变就静默失效）。
  //   固件侧证据：三版三处掩码（0x0C4E0 / 0x0C5F2 / 0x0C62E）全部是 0xFF，
  //   bit7 都能落 NVM，所以三版都必须显示这个开关。
  function isTorqueFw(fwId) { return /_0370/.test(fwId || ''); }

  function visibleSwDefs() {
    var fwId = S.fwItem && (S.fwItem.id || S.fwItem.file) || '';
    return SW_DEFS.filter(function (d) {
      if (d.key === 'EAP' || d.key === 'SUMMON') return isEapFw(fwId);
      if (d.key === 'TORQUE_DND') return isTorqueFw(fwId);
      if (d.key === 'HVAC_DRY') return /_hvac/.test(fwId) || /_all[0-9]/.test(fwId);
      if (d.key === 'GOG') {
        // 绿灯续行要固件里有闸门函数才谈得上（1130 打了 gog 补丁 / 1201 原生）
        return isEapFw(fwId) || isAutoparkFw(fwId) || /gog/.test(fwId);
      }
      return true;
    });
  }

  function renderSwitches(flags, res) {
    S.lastFlags = flags;          // 记住最近一次的设备 flags，换固件时用它重绘
    S.lastSwRes = res || {};
    var wrap = $('swWrap');
    // 未连接：显示占位，让用户清楚「连上盒子后这里就能开关功能」
    if (!S.connected) {
      wrap.innerHTML = '<p class="hint" style="margin:6px 0">尚未连接盒子。点上面「选择盒子并连接」，连上后这里会列出可开关的功能（AP 自动变道 / 红绿灯启停等）。</p>';
      if ($('swBadge')) setBadge('swBadge', '未连接', '');
      return;
    }
    // 授权锁：仅在「盒子支持授权(authCap) 但尚未激活(licensed)」时锁住开关。
    // 老固件/我们自己的改造固件没有 authCap，不受影响、开关照常可用。
    // ★ 1.1.49（261105）官方固件：位语义与自定义固件从 bit4 起不同，且高级功能在 extFlags，
    //    改走独立面板，绝不与下面 SW_DEFS 混用。
    if (is1149Fw(S.fwItem && (S.fwItem.id || S.fwItem.file))) { renderSwitches1149(flags, res); return; }
    var authLocked = !!(S.auth.authCap && !S.auth.licensed);
    renderAuthBanner();
    wrap.innerHTML = '';
    visibleSwDefs().forEach(function (d) {
      // inv=true 表示反向位（固件里清 0 才是"开"），渲染时要取反
      var raw = !!(flags & X.FLAG[d.key]);
      var on = d.inv ? !raw : raw;
      // 依赖未满足时给个视觉提示（例如绿灯续行开着但闸门使能没开）
      var unmet = d.needs && !(flags & X.FLAG[d.needs]) && on;
      var row = document.createElement('label');
      row.className = 'swrow' + (on ? ' on' : '') + (authLocked ? ' locked' : '') + (unmet ? ' unmet' : '');
      var cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = on;
      cb.disabled = authLocked;
      cb.dataset.flag = X.FLAG[d.key];
      if (d.inv) cb.dataset.inv = '1';
      cb.addEventListener('change', function () {
        if (authLocked) return;
        var boxes = wrap.querySelectorAll('input[data-flag]');
        var visibleMask = 0;
        boxes.forEach(function (x) { visibleMask |= parseInt(x.dataset.flag, 10); });
        // ★ 关键：先继承「当前 flags 里没被任何可见开关代表」的位。
        //   否则切任意一个开关都会把隐藏位一并清 0 —— 例如 _0370dnd 固件上
        //   bit7 若因 fwId 没匹配到而不渲染，用户点一下 EAP 就把力矩免打扰关了。
        var next = ((flags & 0xFF) & ~visibleMask) & 0xFF;
        boxes.forEach(function (x) {
          var f = parseInt(x.dataset.flag, 10);
          // 反向位：勾选=清位，不勾=置位
          if (x.dataset.inv === '1') {
            if (!x.checked) next |= f;
          } else {
            if (x.checked) next |= f;
          }
        });
        // 便利处理：主动打开绿灯续行时，若闸门使能没开就一并打开。
        // 只在本次 change 里补，不写进 dataset、不参与回写重建，因此不影响幂等。
        if (d.key === 'GOG' && cb.checked) next |= X.FLAG.GOG_GATE;
        applySwitches(next, res);
      });
      var txt = document.createElement('span');
      txt.innerHTML = '<b>' + escapeHtml(d.label) + '</b><i>' + escapeHtml(d.desc) + '</i>';
      row.appendChild(cb);
      row.appendChild(txt);
      wrap.appendChild(row);
    });
  }

  // 授权横幅：仅在 authCap && !licensed 出现。优先引导刷「解锁版」固件（离线、无需激活），
  // 其次才提示可配置在线激活服务。
  function renderAuthBanner() {
    var box = $('authBanner');
    if (!box) return;
    if (!(S.auth.authCap && !S.auth.licensed)) { box.classList.add('hidden'); box.innerHTML = ''; return; }
    box.classList.remove('hidden');
    if (S.auth.busy) {
      box.className = 'hint warn';
      box.innerHTML = '<b>正在激活盒子…</b>（读取 UID → 换取签名 → 写回）';
      return;
    }
    if (S.auth.errorCode === 'NO_ACTIVATOR') {
      box.className = 'hint warn';
      box.innerHTML = '<b>当前固件需要在线激活，开关暂时只读。</b><br>' +
        '最省事的办法：到上方「3·选择固件」里选 <b>★★ 解锁版·无需激活</b> 那条刷进去，' +
        '刷完再连，开关就直接可用、不再需要激活。' +
        (S.auth.uidHex ? '<br>芯片 UID：<code>' + escapeHtml(S.auth.uidHex) + '</code>' : '');
      return;
    }
    if (S.auth.error) {
      box.className = 'hint err';
      box.innerHTML = '<b>激活失败</b>：' + escapeHtml(S.auth.error) +
        (S.auth.errorCode ? ' <code>(' + escapeHtml(S.auth.errorCode) + ')</code>' : '') +
        '<br>建议直接刷「解锁版」固件：<button id="btnRetryAuth" class="ghost sm">重试激活</button>';
      var rb = $('btnRetryAuth');
      if (rb) rb.onclick = function () { silentSyncDevice(); };
      return;
    }
    box.className = 'hint warn';
    box.innerHTML = '<b>此固件支持授权但尚未激活，开关只读。</b><br>' +
      '建议直接刷「解锁版」固件（无需激活即可开全部开关）。' +
      '<br><button id="btnRetryAuth" class="ghost sm">仍尝试在线激活</button>';
    var rb2 = $('btnRetryAuth');
    if (rb2) rb2.onclick = function () { silentSyncDevice(); };
  }

  // 写开关串行化：连点两个开关会并发写同一 flags 字节，
  // 后一次写的回读会把前一次的结果报成「不一致」（实测 1 秒内连点 EAP + 召唤即触发）。
  // 用一条 promise 链把写入排成队，每次写入都基于「当时最新的勾选状态」重算 flags。
  var swChain = Promise.resolve();

  function applySwitches(flags, res) {
    if (!S.sess) return;
    var mode = res && res.mode;
    var settings = res && res.settings;
    S.swWant = flags;                 // 记录用户最新意图（DOM 回读会被 renderSwitches 重建，不能拿来当依据）
    log('写入开关 flags=0x' + flags.toString(16) + '（' + mode + '）');
    swChain = swChain.then(function () {
      return new Promise(function (r) { setTimeout(r, 150); });   // 合并同一次连点
    }).then(function () {
      if (!S.sess) return;
      var want = (typeof S.swWant === 'number') ? S.swWant : flags;
      return OTA.writeSwitches(S.sess, want, mode, settings).then(function () {
        return new Promise(function (r) { setTimeout(r, 400); });
      }).then(function () {
        return OTA.readSwitches(S.sess, function () {}, S.fwItem && S.fwItem.id || '');
      }).then(function (r2) {
        if (!r2.ok) { log('写入后回读失败', 'warn'); return; }
        if (r2.flags === want) {
          renderSwitches(r2.flags, r2);
          log('回读一致 ✓ flags=0x' + r2.flags.toString(16), 'ok');
        } else if (S.swWant !== want) {
          // 排队期间用户又改了，以最后一次为准，下一环会接着写
          log('回读 0x' + r2.flags.toString(16) + '，期间又有新改动，继续按 0x' + S.swWant.toString(16) + ' 写');
        } else {
          renderSwitches(r2.flags, r2);
          log('回读不一致 ✗ 期望 0x' + want.toString(16) + ' 实际 0x' + r2.flags.toString(16), 'err');
        }
      });
    }).catch(function (e) {
      log('写开关出错：' + e.message, 'err');
    });
  }

  // ── 固件 ─────────────────────────────────────────────────────────────
  // keepSelection=true 时保留当前选中项（后台传/删固件后刷新列表用）
  function loadManifest(keepSelection) {
    var prevSel = keepSelection && $('fwSelect') ? $('fwSelect').value : '';
    return fetch('fw/manifest.json', { cache: 'no-store' })
      .then(function (r) { if (!r.ok) throw new Error('manifest HTTP ' + r.status); return r.json(); })
      .then(function (m) {
        S.manifest = m;
        var sel = $('fwSelect');
        sel.innerHTML = '';
        // 条目有两种写法：{item:{label,note,...}}（正常）与 {label,note,...}（平铺）。
        // 统一归一化成 item 形态；缺 label 的坏条目直接跳过 —— 绝不让一条脏数据
        // 把整个下拉框炸空（曾因 it.item 为 undefined 抛 TypeError，列表全没了）。
        var items = (m.saved || []).map(function (s) {
          var it = (s && s.item && typeof s.item === 'object') ? s.item : s;
          return {
            file: s && s.file,
            item: it,
            size: (s && s.size) || (it && it.size) || 0,
            crcHex: (s && s.crcHex) || (it && it.crc32 ? String(it.crc32).replace(/^0x/i, '') : '')
          };
        }).filter(function (it) { return it.file && it.item && it.item.label; });

        if (!items.length) {
          log('固件清单里没有可用条目（saved=' + ((m.saved || []).length) + '）', 'err');
          return;
        }
        items.forEach(function (it) {
          var o = document.createElement('option');
          o.value = it.file;
          o.textContent = String(it.item.label).replace(/\u2605\s*/, '') + '  \u00b7  ' + (it.size / 1024).toFixed(1) + ' KB';
          sel.appendChild(o);
        });
        if (items.length) {
          // 保留原选中；原项已被删掉时退回第一项
          var want = '';
          if (prevSel) {
            for (var pi = 0; pi < items.length; pi++) {
              if (items[pi].file === prevSel) { want = prevSel; break; }
            }
          }
          var target = want || items[0].file;
          // 选中项没变且固件已载入 → 只更新列表，不重复下载 bin
          var needReload = (target !== prevSel) || !S.fwBytes;
          sel.value = target;
          if (needReload) onFwChange();
        }
        log('固件清单已载入：' + items.length + ' 个', 'ok');
      })
      .catch(function (e) { log('载入固件清单失败：' + e.message, 'err'); });
  }

  function onFwChange() {
    var sel = $('fwSelect');
    var file = sel.value;
    var raw = (S.manifest.saved || []).filter(function (s) { return s.file === file; })[0];
    if (!raw) return;
    // 与 loadManifest 一致：平铺条目也要能取到 item
    var entry = raw;
    if (!entry.item || typeof entry.item !== 'object') {
      entry = {
        file: raw.file, size: raw.size, crcHex: raw.crcHex, md5t: raw.md5t,
        item: { id: raw.id, label: raw.label, note: raw.note, size: raw.size,
                crc32: raw.crc32, sha256: raw.sha256, md5t: raw.md5t }
      };
    }
    S.fwName = file;
    S.fwItem = entry.item;
    $('fwNote').textContent = entry.item.note || '';
    setBadge('fwBadge', '载入中…', 'busy');

    // 带上清单里的 CRC 做查询参数：内容一换 URL 就变，CDN/浏览器缓存都绕不过去。
    // 之前固件设了 max-age=86400，而 manifest 是 no-store，结果页面拿到旧 bin 比新 CRC，报「CRC 不符」。
    var ver = String(entry.crcHex || entry.item && entry.item.crc32 || '').replace(/^0x/i, '');
    var url = file + (ver ? '?v=' + ver : '');
    fetch(url, { cache: 'no-store' })
      .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.arrayBuffer(); })
      .then(function (buf) {
        var bytes = new Uint8Array(buf);
        S.fwBytes = bytes;
        var info = X.crc32Official(bytes, 256);
        var got = (info.crcData >>> 0).toString(16).toUpperCase().padStart(8, '0');
        var want = String(entry.crcHex || '').replace(/^0x/i, '').toUpperCase();
        var match = got === want;

        // 0x08000258 是固件总长度（u16 小端）。设备在最后一包拿它跟 OTA 申报的
        // totalLength 比对，不一致就报「包 #N 连续 8 次失败」并断开。
        var hdrLen = bytes[0x258] | bytes[0x259] << 8;
        var lenOk = hdrLen === bytes.length;

        // 0x025A..0x0269 是完整性校验值（整固件 MD5[8:24] 大写）。Bootloader 在末包
        // 校验它，不符会直接复位断开（不回 NAK），表现为「包 #N 连续失败」。
        // 浏览器无内置 MD5，这里比对清单里构建时写入的值。
        var storedMd5 = '';
        for (var mi = 0x25A; mi < 0x26A; mi++) storedMd5 += String.fromCharCode(bytes[mi]);
        var wantMd5 = String(entry.item && entry.item.md5t || '').toUpperCase();
        var md5Ok = wantMd5 ? (storedMd5 === wantMd5) : /^[0-9A-F]{16}$/.test(storedMd5);

        $('fwSize').textContent = bytes.length.toLocaleString() + ' 字节（' + info.totalNumber + ' 包 × 256B）';
        $('fwCrc').textContent = '0x' + got + (match ? '  ✓ 与清单一致' : '  ✗ 清单为 0x' + want);
        $('fwCrc').className = match ? 'ok' : 'err';

        if ($('fwLen')) {
          $('fwLen').textContent = hdrLen.toLocaleString() + ' / 实际 ' + bytes.length.toLocaleString() +
            (lenOk ? '  ✓ 一致' : '  ✗ 不一致，刷到末包会失败');
          $('fwLen').className = lenOk ? 'ok' : 'err';
        }
        if ($('fwMd5')) {
          $('fwMd5').textContent = storedMd5 +
            (wantMd5 ? (md5Ok ? '  ✓ 一致' : '  ✗ 清单为 ' + wantMd5) : '  （清单无此值，仅格式校验）');
          $('fwMd5').className = md5Ok ? 'ok' : 'err';
        }
        if (!lenOk) {
          match = false;
          log('固件头长度字段 ' + hdrLen + ' ≠ 文件长度 ' + bytes.length +
              '：设备会在最后一包拒收，请重新生成固件', 'err');
        }
        if (!md5Ok) {
          match = false;
          log('固件头完整性值 ' + storedMd5 + ' ≠ 清单 ' + wantMd5 +
              '：设备末包校验会失败并断开，请用 build_eap_patch.py 重新生成', 'err');
        }

        var sp = bytes[0] | bytes[1] << 8 | bytes[2] << 16 | bytes[3] << 24;
        var pc = bytes[4] | bytes[5] << 8 | bytes[6] << 16 | bytes[7] << 24;
        $('fwVector').textContent = 'SP=0x' + (sp >>> 0).toString(16).toUpperCase() +
          '  Reset=0x' + (pc >>> 0).toString(16).toUpperCase() +
          ((pc >>> 0) & 1 ? '（Thumb）' : '（⚠ 不是有效 Thumb 地址）');

        var vstr = '';
        for (var i = 0; i < Math.min(bytes.length, 0x400); i++) {
          var c = bytes[i];
          if (c >= 32 && c < 127) vstr += String.fromCharCode(c);
          else if (vstr.length > 3 && vstr.slice(-1) !== ' ') vstr += ' ';
        }
        var m = /MCU_[A-Za-z0-9_.]{3,24}/.exec(vstr);
        $('fwVerStr').textContent = m ? m[0] : '(未检出)';

        setBadge('fwBadge', match ? '预检通过' : 'CRC 不符', match ? 'ok' : 'err');
        log('固件就绪：' + file + '  ' + bytes.length + 'B  CRC=0x' + got + (match ? ' ✓' : ' ✗'), match ? 'ok' : 'err');
        // 固件变了，开关列表要跟着换（EAP 版有 EAP/召唤，泊车版有自动泊车）
        if (S.lastFlags !== null && S.lastFlags !== undefined) {
          renderSwitches(S.lastFlags, S.lastSwRes || {});
        }
        renderButtons();
      })
      .catch(function (e) {
        setBadge('fwBadge', '载入失败', 'err');
        S.fwBytes = null;
        log('载入固件失败：' + e.message, 'err');
        renderButtons();
      });
  }

  // ── 刷写 ─────────────────────────────────────────────────────────────
  function onFlash() {
    if (!S.sess || !S.fwBytes) return;
    if (S.busy) return;

    var retries = parseInt($('optRetries').value, 10) || 8;
    var gap = parseInt($('optGap').value, 10) || 0;
    var agree = $('ckAgree');
    if (!agree.checked) {
      log('请先勾选「我知道刷写风险」', 'warn');
      return;
    }

    S.busy = true; S.otaRunning = true;
    renderButtons();
    $('progWrap').classList.remove('hidden');
    setProgress(0, '准备中…');
    $('otaMsg').textContent = '';

    var t0 = Date.now();
    OTA.flash(S.sess, S.fwBytes, { retries: retries, interPacketMs: gap }, function (ev) {
      switch (ev.type) {
        case 'preflight':
          log('预检：' + ev.fwTypeName + '  ' + ev.info.totalLength + 'B / ' + ev.info.totalNumber + ' 包  CRC=0x' + ev.crcHex, 'ok');
          log('提示：前 ' + ev.unprotectedPrefix + ' 字节（含向量表）不参与 CRC', 'warn');
          setProgress(0, '进入升级模式…');
          break;
        case 'info-ok':
          log('设备已进入升级模式（共 ' + ev.totalNumber + ' 包）', 'ok');
          break;
        case 'packet-retry':
          // ★ 第 1 次失败也要写日志：以前只记 attempt>1，把「设备 status=0x02 拒包」
          //   藏起来，只剩超时/掉线，导致排查方向被带偏到 BLE 链路。
          log('包 #' + ev.seq + ' 第 ' + ev.attempt + ' 次失败：' + ev.error, 'warn');
          break;
        case 'packet-ok':
          setProgress(ev.percent, '写入 ' + ev.seq + '/' + ev.total + '（' + ev.percent + '%）');
          if (ev.seq % 20 === 0 || ev.seq === ev.total) log('包 #' + ev.seq + '/' + ev.total + '  ok');
          break;
        case 'verifying':
          setProgress(100, '等待设备校验…');
          log('数据发完，等设备校 CRC（可能要十几秒）', 'warn');
          break;
        case 'done':
          setProgress(100, '完成');
          log('刷写成功：' + ev.meaning, 'ok');
          finishFlash(true, Date.now() - t0);
          break;
        case 'done-reboot':
          setProgress(100, '完成（设备重启中）');
          log(ev.message, 'ok');
          finishFlash(true, Date.now() - t0);
          break;
        case 'abort':
          log('中止：' + ev.error, 'err');
          if (S.fwBytes && S.fwBytes.length) {
            var _n = Math.ceil(S.fwBytes.length / 256);
            var _tail = S.fwBytes.length - (_n - 1) * 256;
            log('汇总：固件 ' + S.fwBytes.length + 'B / ' + _n + ' 包 / 末包 ' + _tail + 'B' +
                (_tail % 4 ? ' ⚠ 非 4 字节对齐' : '') +
                '；失败包 #' + (ev.seq || '?') + '；此前成功 ' + ((ev.seq || 1) - 1) + ' 包', 'warn');
          }
          if (ev.linkLost) {
            log('★ 这是 BLE 链路掉线，不是固件问题，也不是设备拒包。', 'warn');
          }
          break;
      }
    }).then(function () {
      if (S.otaRunning) finishFlash(true, Date.now() - t0);
    }).catch(function (e) {
      setProgress(0, '失败');
      $('otaMsg').textContent = e.message;
      log('刷写失败：' + e.message, 'err');
      if (e.linkLost) {
        log('━━ 故障类型：BLE 链路掉线 ━━', 'err');
        log('设备没有拒包，固件也没有问题 —— 是手机与盒子的蓝牙连接断了。', 'warn');
        log('常见原因：① 手机锁屏/切后台 ② 走远或被身体遮挡 ③ 车机/手机其它蓝牙抢占 ④ 盒子 12V 供电抖动。', 'warn');
        log('处置：等 5 秒 → 重新连接 → 把「包间延时」调到 20–30ms → 屏幕常亮、别切后台 → 从头重刷。', 'warn');
        $('startSeqRow').classList.remove('hidden');
        $('startSeqHint').textContent = '本次失败点：包 #' + e.abortSeq + '（链路掉线）。设备停在 bootloader，重新连接后从头重刷。';
      } else if (e.abortSeq) {
        log('中止在包 #' + e.abortSeq + '。前 ' + (e.abortSeq - 1) + ' 包可能已写入，若其中有补丁，跳转目标可能没写完——请从头重刷，不要续刷。', 'warn');
        $('startSeqRow').classList.remove('hidden');
        $('startSeqHint').textContent = '本次失败点：包 #' + e.abortSeq + '（设备拒包/超时）。从头重刷即可。';
      }
      S.busy = false; S.otaRunning = false;
      renderButtons();
    });
  }

  function finishFlash(ok, ms) {
    S.busy = false; S.otaRunning = false;
    renderButtons();
    log('总耗时 ' + (ms / 1000).toFixed(1) + ' 秒', 'ok');
    if (ok) {
      setTimeout(function () {
        log('刷新设备状态…');
        BLE.connect(S.device, { log: function (d, h) { log((d === 'tx' ? '→ ' : '← ') + h, d); } })
          .then(function (s) { return attachSession(s); })   // ★ 刷完重连也要起轮询
          // ★ 22:13：刷完自动读一次状态页，把「目标固件 vs 实际页数/magic」上报，
          //   下次一眼就能确认盒子到底跑没跑新固件，不用再靠用户截图。
          .then(function () {
            return OTA.readSwitches(S.sess, function () {}, S.fwItem && S.fwItem.id || '')
              .then(function (r) {
                var st = (r && r.status) || {};
                var pi = st.pageInfo || {};
                var ep = st.epas || {};
                var tgt = (S.fwItem && S.fwItem.id) || '';
                var ok = (pi.got || 0) >= 6;
                pushDiagSnapshotSafe(ok ? 'flashVerify-ok' : 'flashVerify-BAD', st,
                  '刷后验证：目标=' + tgt + '；实读页数=' + (pi.got || 0) +
                  '/' + (pi.declared || 0) + '；镜像=' + (st.imgLen || 0) + 'B' +
                  '；页magic=[' + (pi.magics || []).map(function (m) {
                    return ('0' + m.toString(16)).slice(-2);
                  }).join(' ') + ']；kind=' + (ep.kind || '无') +
                  (ok ? ' ✓ 新固件已运行' : ' ✗ 仍非 all 系列6页固件'));
                log(ok ? '刷后验证：6 页固件已运行 ✓' : '刷后验证：状态页只有 ' +
                    (pi.got || 0) + ' 页，可能未切到新固件', ok ? 'ok' : 'err');
              }).catch(function () {});
          })
          .catch(function () {});
      }, 3500);
    }
  }

  function setProgress(pct, text) {
    $('progBar').style.width = Math.max(0, Math.min(100, pct)) + '%';
    $('progPct').textContent = pct + '%';
    $('progText').textContent = text || '';
  }

  function renderButtons() {
    var canFlash = S.connected && S.fwBytes && !S.busy;
    $('btnConnect').disabled = S.busy;
    $('btnDisconnect').disabled = !S.connected || S.busy;
    $('btnRefresh').disabled = !S.connected || S.busy;
    $('btnFlash').disabled = !canFlash;
    $('btnFlash').textContent = S.busy ? '刷写中…' : '开始刷写';

    var env = [];
    if (!S.connected) env.push('未连接盒子');
    if (!S.fwBytes) env.push('未选固件');
    $('flashHint').textContent = env.length ? ('还差：' + env.join('、')) : '准备就绪';
    $('flashHint').className = 'hint ' + (env.length ? 'warn' : 'ok');
  }

  // ── 启动 ─────────────────────────────────────────────────────────────
  function init() {
    if (!BLE.supported()) {
      $('bleHint').innerHTML = '这台浏览器不支持 Web Bluetooth。<br>' +
        '安卓请用 <b>Chrome</b> 或 <b>Edge</b>；iOS：' +
        '<a href="https://apps.apple.com/cn/search?term=Bluefy" target="_blank" rel="noopener" ' +
        'style="color:#4d9dff;text-decoration:underline"><b>安装 Bluefy</b></a>' +
        ' 后用 Bluefy 打开本页。';
      $('bleHint').className = 'hint warn';
      setBadge('bleBadge', '不支持', 'err');
    }
    $('btnConnect').addEventListener('click', onPickDevice);
    $('btnDisconnect').addEventListener('click', onDisconnect);
    $('btnRefresh').addEventListener('click', refreshAll);
    $('btnFlash').addEventListener('click', onFlash);
    $('fwSelect').addEventListener('change', onFwChange);
    $('btnClearLog').addEventListener('click', function () {
      S.logs = []; $('logBox').innerHTML = '';
    });
    $('btnCopyLog').addEventListener('click', function () {
      var txt = S.logs.map(function (l) { return l.t + ' ' + l.m; }).join('\n');
      if (navigator.clipboard) navigator.clipboard.writeText(txt).then(function () { log('日志已复制'); });
      else { window.prompt('复制下面的日志', txt); }
    });
    // 诊断实时回传开关（状态存 localStorage，下次打开保持上次的选择）
    var chkDiag = $('chkDiagPush');
    if (chkDiag) {
      chkDiag.checked = diagEnabled();
      chkDiag.addEventListener('change', function () { setDiagEnabled(chkDiag.checked); });
    }
    renderDiagBadge();
    loadManifest();

    // ── 后台传/删固件后，前台不会自动感知（manifest 只在页面加载时读一次）──
    //    这里补三条路径：手动按钮、窗口重新获得焦点、标签页重新可见。
    //    节流 1.5 秒，避免焦点来回切时刷屏。
    var _lastManifestAt = 0;
    function refreshManifest() {
      var now = Date.now();
      if (now - _lastManifestAt < 1500) return;
      _lastManifestAt = now;
      loadManifest(true);
    }
    var bh = document.getElementById('fwRefresh');
    if (bh) bh.addEventListener('click', function () { _lastManifestAt = 0; refreshManifest(); });
    window.addEventListener('focus', refreshManifest);
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) refreshManifest();
    });
    renderSwitches(null, {});
    renderButtons();
    log('页面就绪。全程只与盒子本体通信，诊断快照除外（见「诊断实时回传」）。');
  }

  document.addEventListener('DOMContentLoaded', init);
}());